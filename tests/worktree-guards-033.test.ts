import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sanitizeSubtaskMessage, verifyWorkerTree } from '../src/adapters/git-guards';
import {
  MemoryWorktreeStateStore,
  ReleasedWorktreeSlotError,
  SqliteWorktreeStateStore,
  WorktreeSlotPool,
} from '../src/adapters/worktree-slots';
import type { WorktreeSlot } from '../src/adapters/worktree-slots';
import { WorkerCheckError, postboxChecks } from '../src/adapters/worker-checks';
import { SCHEMA_SQL } from '../src/store/sqlite/schema';

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const result = await execute(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, shell: false, timeout: 15_000 },
  );
  return result.stdout.trim();
}

const run = { tenantId: 'team', runId: 'run-1' };
const assignment = (taskId: string, attempt = 0) => ({ ...run, taskId, attempt });
let root: string;
let remote: string;
let postboxHome: string;
let pool: WorktreeSlotPool;
let baseSha: string;

async function openRun(activePool = pool) {
  return activePool.prepareRun({
    ...run,
    repoScope: 'org/project',
    remoteUrl: remote,
    baseBranch: 'main',
  });
}

async function commit(
  slot: WorktreeSlot,
  path: string,
  text: string,
  message = 'Implement change',
) {
  await writeFile(join(slot.path, path), text);
  await git(slot.path, 'add', '--', path);
  await git(slot.path, 'commit', '-m', message);
  return git(slot.path, 'rev-parse', 'HEAD');
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-worktree-')));
  remote = join(root, 'original');
  postboxHome = join(root, '.postbox');
  await mkdir(remote);
  await git(remote, 'init', '-b', 'main');
  await writeFile(join(remote, 'tracked file.txt'), 'original\n');
  await git(remote, 'add', '.');
  await git(remote, 'commit', '-m', 'Initial tree');
  baseSha = await git(remote, 'rev-parse', 'HEAD');
  pool = new WorktreeSlotPool({ postboxHome, maxSlots: 2 });
}, 15_000);

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('033: an isolated worktree pool', () => {
  it('prepares peer history before claiming work and preserves published downstream history', async () => {
    await openRun();
    const worker = await pool.claimWork(assignment('downstream'));
    const downstream = await commit(worker, 'downstream.txt', 'downstream\n');
    await pool.completeWork(worker);
    await pool.completeReview(
      await pool.claimReview(assignment('downstream')),
      'SHIP',
      async () => {},
    );
    await writeFile(join(remote, 'peer.txt'), 'peer\n');
    await git(remote, 'add', '.');
    await git(remote, 'commit', '-m', 'Peer change');
    const peer = await git(remote, 'rev-parse', 'HEAD');
    await openRun();
    let authorizations = 0;
    const prepared = await pool.prepareDependency(
      { ...run, satisfiedSha: peer, expectedIntegrationSha: downstream },
      async () => {
        authorizations++;
      },
    );
    expect(prepared.kind).toBe('integrated');
    expect(authorizations).toBe(1);
    const published = await git(remote, 'rev-parse', 'postbox/run-run-1');
    expect(published).toBe(prepared.integrationSha);
    await git(remote, 'merge-base', '--is-ancestor', peer, published);
    await git(remote, 'merge-base', '--is-ancestor', downstream, published);
    const next = await pool.claimWork(assignment('next'));
    expect(next.baseSha).toBe(published);
    expect(await readFile(join(next.path, 'peer.txt'), 'utf8')).toBe('peer\n');
    expect(await readFile(join(next.path, 'downstream.txt'), 'utf8')).toBe('downstream\n');
    await pool.release(next);
  }, 20_000);

  it('reports peer preparation conflicts without publishing a partial merge', async () => {
    await openRun();
    const worker = await pool.claimWork(assignment('downstream'));
    const downstream = await commit(worker, 'tracked file.txt', 'downstream\n');
    await pool.completeWork(worker);
    await pool.completeReview(
      await pool.claimReview(assignment('downstream')),
      'SHIP',
      async () => {},
    );
    await writeFile(join(remote, 'tracked file.txt'), 'peer\n');
    await git(remote, 'add', '.');
    await git(remote, 'commit', '-m', 'Conflicting peer change');
    const peer = await git(remote, 'rev-parse', 'HEAD');
    await openRun();
    const prepared = await pool.prepareDependency(
      { ...run, satisfiedSha: peer, expectedIntegrationSha: downstream },
      async () => {
        throw new Error('conflicting preparation must not push');
      },
    );
    expect(prepared).toEqual({
      kind: 'integration_conflict',
      integrationSha: downstream,
      paths: ['tracked file.txt'],
    });
    expect(await git(remote, 'rev-parse', 'postbox/run-run-1')).toBe(downstream);
    await expect(
      pool.prepareDependency(
        { ...run, satisfiedSha: peer, expectedIntegrationSha: peer },
        async () => {},
      ),
    ).rejects.toThrow('discard downstream history');
  }, 20_000);

  it('hands the reviewer the exact worker SHA and starts the next wave from the shipped tip', async () => {
    const state = await openRun();
    expect(state).toMatchObject({
      baseSha,
      integrationSha: baseSha,
      integrationBranch: 'postbox/run-run-1',
    });
    const slot = await pool.claimWork(assignment('first'));
    expect(slot.path).toContain(join(postboxHome, 'worktrees', 'org', 'project'));
    expect(await git(slot.path, 'branch', '--show-current')).toBe('postbox/run-1/first/a0');
    const head = await commit(slot, 'new.txt', 'first wave\n');
    expect(await pool.completeWork(slot)).toMatchObject({ baseSha, reviewedSha: head });

    const review = await pool.claimReview(assignment('first'));
    expect(await git(review.path, 'branch', '--show-current')).toBe('');
    expect(await git(review.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(
      await git(review.path, 'diff', '--name-only', `${review.baseSha}...${review.reviewedSha}`),
    ).toBe('new.txt');
    await expect(pool.completeReview(review, 'SHIP')).resolves.toMatchObject({
      record: { reviewedSha: head, integratedSha: head },
      integration: { kind: 'integrated', integrationSha: head },
    });
    const next = await pool.claimWork(assignment('second'));
    expect(next.baseSha).toBe(head);
    expect(await readFile(join(next.path, 'new.txt'), 'utf8')).toBe('first wave\n');
    expect(await git(remote, 'rev-parse', 'HEAD')).toBe(baseSha);
    expect(await git(remote, 'status', '--porcelain')).toBe('');
    await pool.release(next);
  }, 20_000);

  it('rejects dirty, empty and unchanged rework without advancing review state', async () => {
    await openRun();
    const first = await pool.claimWork(assignment('task'));
    await expect(pool.completeWork(first)).rejects.toHaveProperty('code', 'NO_COMMITS_PRODUCED');
    await writeFile(join(first.path, 'untracked'), 'scratch');
    await expect(pool.completeWork(first)).rejects.toHaveProperty('code', 'DIRTY_WORKTREE');
    await rm(join(first.path, 'untracked'));
    const previous = await commit(first, 'tracked file.txt', 'worker change\n');
    await pool.completeWork(first);
    await pool.completeReview(await pool.claimReview(assignment('task')), 'NEEDS_WORK');

    const sibling = await pool.claimWork(assignment('sibling'));
    await commit(sibling, 'unrelated.txt', 'unrelated integration change\n');
    await pool.completeWork(sibling);
    await pool.completeReview(await pool.claimReview(assignment('sibling')), 'SHIP');

    const rework = await pool.claimWork(assignment('task', 1));
    expect(rework.baseSha).toBe(previous);
    await expect(pool.completeWork(rework)).rejects.toHaveProperty('code', 'NO_REWORK_COMMIT');
    await git(rework.path, 'reset', '--hard', baseSha);
    await expect(verifyWorkerTree(rework.path, { baseSha: previous })).rejects.toHaveProperty(
      'code',
      'NO_COMMITS_PRODUCED',
    );
    await git(rework.path, 'reset', '--hard', previous);
    const head = await commit(rework, 'tracked file.txt', 'review fix\n');
    await expect(pool.completeWork(rework)).resolves.toMatchObject({
      attempt: 1,
      baseSha: previous,
      reviewedSha: head,
    });
  }, 20_000);

  it('reopens pinned run and attempt state from the canonical SQLite tables', async () => {
    const dbPath = join(root, 'state.db');
    const task = assignment(`${run.runId}:task`);
    const first = new Database(dbPath);
    let reviewedSha: string;
    try {
      first.exec(SCHEMA_SQL);
      const store = new SqliteWorktreeStateStore(first);
      const originalPool = new WorktreeSlotPool({ postboxHome, store });
      await openRun(originalPool);
      const slot = await originalPool.claimWork(task);
      reviewedSha = await commit(slot, 'persistent.txt', 'durable revision\n');
      await originalPool.completeWork(slot);
    } finally {
      first.close();
    }
    const second = new Database(dbPath);
    try {
      const store = new SqliteWorktreeStateStore(second);
      const resumedPool = new WorktreeSlotPool({ postboxHome, store });
      await expect(openRun(resumedPool)).resolves.toMatchObject({ baseSha });
      const review = await resumedPool.claimReview(task);
      expect(review.reviewedSha).toBe(reviewedSha);
      await resumedPool.completeReview(review, 'SHIP');
      expect(store.getRun(run)).toMatchObject({ baseSha, integrationSha: reviewedSha });
      expect(store.getAttempt(task)).toMatchObject({
        reviewedSha,
        integratedSha: reviewedSha,
      });
    } finally {
      second.close();
    }
  }, 15_000);

  it('fetches a pinned review commit on a separate host and refreshes an existing run ref', async () => {
    const reviewerPool = new WorktreeSlotPool({ postboxHome: join(root, 'reviewer-home') });
    const state = await openRun();
    await openRun(reviewerPool);
    const slot = await pool.claimWork(assignment('remote-task'));
    const reviewedSha = await commit(slot, 'remote.txt', 'from another host\n');
    await pool.completeWork(slot);
    await git(slot.repositoryPath, 'push', 'origin', `refs/heads/${slot.branch}`);

    const review = await reviewerPool.claimReview({
      ...assignment('remote-task'),
      baseSha,
      reviewedSha,
    });
    expect(await git(review.path, 'rev-parse', 'HEAD')).toBe(reviewedSha);
    await reviewerPool.completeReview(review, 'SHIP');
    await git(review.repositoryPath, 'push', 'origin', `refs/heads/${state.integrationBranch}`);
    await expect(openRun()).resolves.toMatchObject({ baseSha, integrationSha: reviewedSha });
    const next = await pool.claimWork(assignment('next'));
    expect(next.baseSha).toBe(reviewedSha);
    expect(await git(remote, 'rev-parse', 'HEAD')).toBe(baseSha);
    await pool.release(next);
  }, 25_000);

  it('fetches a nonadjacent reviewed retry source on a fresh host and preserves its ref', async () => {
    await openRun();
    const retryPool = new WorktreeSlotPool({ postboxHome: join(root, 'retry-home') });
    await openRun(retryPool);
    const first = await pool.claimWork(assignment('remote-retry'));
    const previousReviewedSha = await commit(first, 'retry.txt', 'reviewed work\n');
    await pool.completeWork(first);
    await git(first.repositoryPath, 'push', 'origin', `refs/heads/${first.branch}`);

    const retryClaim = {
      ...assignment('remote-retry', 3),
      previousAttempt: 0,
      previousReviewedSha,
    };
    const retry = await retryPool.claimWork(retryClaim);
    expect(retry.baseSha).toBe(previousReviewedSha);
    expect(await git(retry.path, 'rev-parse', 'HEAD')).toBe(previousReviewedSha);
    expect(await readFile(join(retry.path, 'retry.txt'), 'utf8')).toBe('reviewed work\n');
    await expect(retryPool.completeWork(retry)).rejects.toHaveProperty('code', 'NO_REWORK_COMMIT');
    const reviewedSha = await commit(retry, 'retry.txt', 'reviewed work with fix\n');
    await expect(retryPool.completeWork(retry)).resolves.toMatchObject({
      attempt: 3,
      baseSha: previousReviewedSha,
      reviewedSha,
    });
    expect(await git(remote, 'rev-parse', `refs/heads/${first.branch}`)).toBe(previousReviewedSha);
    expect(await git(first.repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
      previousReviewedSha,
    );
    expect(await git(retry.repositoryPath, 'rev-parse', `refs/heads/${retry.branch}`)).toBe(
      reviewedSha,
    );
  }, 25_000);

  it.each(['untracked changes', 'moving HEAD'])(
    'rejects a reviewer making %s and allows a clean re-review',
    async (change) => {
      const state = await openRun();
      const work = await pool.claimWork(assignment('task'));
      const head = await commit(work, 'tracked file.txt', 'worker change\n');
      await pool.completeWork(work);
      const review = await pool.claimReview(assignment('task'));
      if (change === 'moving HEAD') await git(review.path, 'reset', '--hard', baseSha);
      else await writeFile(join(review.path, 'untracked'), 'unsafe reviewer edit');
      const rejection = await pool.completeReview(review, 'SHIP').catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(ReleasedWorktreeSlotError);
      expect(rejection).toMatchObject({
        code: 'REVIEWER_MODIFIED_TREE',
        leaseId: review.leaseId,
      });
      expect(await git(work.repositoryPath, 'rev-parse', state.integrationBranch)).toBe(baseSha);
      await expect(readFile(join(review.path, 'untracked'))).rejects.toHaveProperty(
        'code',
        'ENOENT',
      );
      const retry = await pool.claimReview(assignment('task'));
      expect(await git(retry.path, 'rev-parse', 'HEAD')).toBe(head);
      await expect(pool.completeReview(retry, 'SHIP')).resolves.toMatchObject({
        record: { integratedSha: head },
      });
    },
    20_000,
  );

  it('quarantines review metadata pointing outside its assigned worktree', async () => {
    await openRun();
    const worker = await pool.claimWork(assignment('task'));
    const reviewedSha = await commit(worker, 'changed.txt', 'worker change\n');
    await pool.completeWork(worker);
    const review = await pool.claimReview(assignment('task'));
    await rm(join(review.path, '.git'));
    await symlink(join(remote, '.git'), join(review.path, '.git'));
    const rejection = await pool.completeReview(review, 'SHIP').catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: 'REVIEWER_MODIFIED_TREE' });
    expect(rejection).not.toBeInstanceOf(ReleasedWorktreeSlotError);
    expect(rejection).not.toHaveProperty('leaseId');
    const retry = await pool.claimReview(assignment('task'));
    expect(retry.path).not.toBe(review.path);
    expect(await git(retry.path, 'rev-parse', 'HEAD')).toBe(reviewedSha);
    expect(await git(remote, 'rev-parse', 'HEAD')).toBe(baseSha);
    await pool.release(retry);
  }, 15_000);

  it('withholds release proof when removing a modified reviewer checkout fails', async () => {
    await openRun();
    const worker = await pool.claimWork(assignment('task'));
    await commit(worker, 'changed.txt', 'worker change\n');
    await pool.completeWork(worker);
    const review = await pool.claimReview(assignment('task'));
    await writeFile(join(review.path, 'untracked'), 'unsafe reviewer edit');
    await git(review.repositoryPath, 'worktree', 'lock', review.path);
    try {
      const rejection = await pool.completeReview(review, 'SHIP').catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(Error);
      expect(rejection).not.toBeInstanceOf(ReleasedWorktreeSlotError);
      expect(rejection).not.toHaveProperty('leaseId');
      expect(await readFile(join(review.path, 'untracked'), 'utf8')).toBe('unsafe reviewer edit');
      await expect(pool.verifySlot(review)).resolves.toBeUndefined();
    } finally {
      await git(review.repositoryPath, 'worktree', 'unlock', review.path);
      await pool.release(review, { interrupted: true });
    }
  }, 15_000);

  it('merges disjoint sibling commits and reports a conflict without advancing the run ref', async () => {
    const state = await openRun();
    const left = await pool.claimWork(assignment('left'));
    const right = await pool.claimWork(assignment('right'));
    const [leftSha, rightSha] = await Promise.all([
      commit(left, 'left.txt', 'left\n'),
      commit(right, 'right.txt', 'right\n'),
    ]);
    await Promise.all([pool.completeWork(left), pool.completeWork(right)]);
    await pool.completeReview(await pool.claimReview(assignment('left')), 'SHIP');
    const merged = await pool.completeReview(await pool.claimReview(assignment('right')), 'SHIP');
    expect(merged.integration?.kind).toBe('integrated');
    const integrationSha = merged.record.integratedSha!;
    expect(await git(left.repositoryPath, 'show', '-s', '--format=%P', integrationSha)).toBe(
      `${leftSha} ${rightSha}`,
    );

    const winner = await pool.claimWork(assignment('winner'));
    const conflicting = await pool.claimWork(assignment('conflicting'));
    expect(winner.baseSha).toBe(integrationSha);
    const [winnerSha, conflictSha] = await Promise.all([
      commit(winner, 'tracked file.txt', 'winning side\n'),
      commit(conflicting, 'tracked file.txt', 'conflicting side\n'),
    ]);
    await Promise.all([pool.completeWork(winner), pool.completeWork(conflicting)]);
    await pool.completeReview(await pool.claimReview(assignment('winner')), 'SHIP');
    await expect(
      pool.completeReview(await pool.claimReview(assignment('conflicting')), 'SHIP'),
    ).resolves.toMatchObject({
      record: { integratedSha: null, reviewedSha: conflictSha },
      integration: {
        kind: 'integration_conflict',
        integrationSha: winnerSha,
        paths: ['tracked file.txt'],
      },
    });
    expect(await git(left.repositoryPath, 'rev-parse', state.integrationBranch)).toBe(winnerSha);
    expect((await pool.claimWork(assignment('conflicting', 1))).baseSha).toBe(winnerSha);
  }, 30_000);

  it('preserves uncommitted work in a rescue ref before returning the bounded slot', async () => {
    pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    await openRun();
    const first = await pool.claimWork(assignment('interrupted'));
    await writeFile(join(first.path, 'tracked file.txt'), 'dirty tracked\n');
    await writeFile(join(first.path, 'abandoned.txt'), 'dirty untracked\n');
    await expect(pool.claimWork(assignment('blocked'))).rejects.toHaveProperty(
      'code',
      'NO_FREE_WORKTREE_SLOT',
    );
    const record = await pool.release(first, { interrupted: true });
    expect(record?.rescueRef).toBe('refs/postbox/rescue/run-1/interrupted/0');
    expect(await git(first.repositoryPath, 'show', `${record!.rescueRef}:abandoned.txt`)).toBe(
      'dirty untracked',
    );
    expect(await git(first.repositoryPath, 'show', `${record!.rescueRef}:tracked file.txt`)).toBe(
      'dirty tracked',
    );
    const next = await pool.claimWork(assignment('next'));
    expect(next.path).toBe(first.path);
    expect(await git(next.path, 'status', '--porcelain')).toBe('');
    await expect(pool.release(first)).rejects.toHaveProperty('code', 'STALE_WORKTREE_SLOT');
    await pool.release(next);
  }, 20_000);

  it('prepares private copies of both dependency sets only for matching manifests', async () => {
    await openRun();
    const slot = await pool.claimWork(assignment('deps'));
    const install = join(root, 'trusted');
    const checks = postboxChecks(install, 'a'.repeat(64));
    for (const dir of ['.', 'bb-plugin-postbox']) {
      await mkdir(join(install, dir, 'node_modules'), { recursive: true });
      await mkdir(join(slot.path, dir), { recursive: true });
      await writeFile(join(install, dir, 'node_modules', 'fixture'), 'original');
      for (const base of [slot.path, install]) {
        await writeFile(join(base, dir, 'package.json'), '{}');
        await writeFile(join(base, dir, 'package-lock.json'), '{}');
      }
    }
    await writeFile(join(slot.path, 'package-lock.json'), 'different');
    await expect(checks.prepare(slot)).rejects.toThrow('manifest mismatch');
    await writeFile(join(slot.path, 'package-lock.json'), '{}');
    await checks.prepare(slot);
    for (const dir of ['.', 'bb-plugin-postbox']) {
      const file = join(dir, 'node_modules', 'fixture');
      expect(await readFile(join(slot.path, file), 'utf8')).toBe('original');
      await writeFile(join(slot.path, file), 'changed');
      expect(await readFile(join(install, file), 'utf8')).toBe('original');
    }
    await expect(checks.prepare(slot)).rejects.toThrow();
  });

  it('restores only the pinned prior rescue as edits and commits them on the new attempt', async () => {
    pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    await openRun();
    const first = await pool.claimWork(assignment('recover'));
    await writeFile(join(first.path, 'new.txt'), 'saved work\n');
    const record = await pool.release(first, { interrupted: true });
    const pin = await git(first.repositoryPath, 'rev-parse', record!.rescueRef!);
    const other = await pool.claimWork(assignment('other', 1));
    expect(await pool.restoreRescue(other, pin)).toBe(false);
    await pool.release(other);
    const next = await pool.claimWork(assignment('recover', 1));
    expect(await pool.restoreRescue(next, next.baseSha)).toBe(false);
    expect(await pool.restoreRescue(next, pin)).toBe(true);
    expect(await git(next.path, 'rev-parse', 'HEAD')).toBe(next.baseSha);
    expect(await git(next.path, 'status', '--porcelain')).toBe('?? new.txt');
    const sha = await pool.commitEdits(next);
    expect(await git(next.path, 'show', `${sha}:new.txt`)).toBe('saved work');
    expect((await pool.completeWork(next)).reviewedSha).toBe(sha);
  });

  it.each(['file', 'memory', 'sqlite'] as const)(
    'seeds retries from the latest earlier reviewed record in the %s store',
    async (kind) => {
      const database = kind === 'sqlite' ? new Database(join(root, 'retry.db')) : undefined;
      try {
        database?.exec(SCHEMA_SQL);
        pool = new WorktreeSlotPool({
          postboxHome,
          store: database
            ? new SqliteWorktreeStateStore(database)
            : kind === 'memory'
              ? new MemoryWorktreeStateStore()
              : undefined,
        });
        await openRun();
        const first = await pool.claimWork(assignment('reviewed'));
        const firstSha = await commit(first, 'new.txt', 'saved work\n');
        await pool.completeWork(first);
        const second = await pool.claimWork(assignment('reviewed', 2));
        expect(second.baseSha).toBe(firstSha);
        expect(await pool.restoreRescue(second, firstSha)).toBe(false);
        await expect(pool.completeWork(second)).rejects.toHaveProperty('code', 'NO_REWORK_COMMIT');
        const secondSha = await commit(second, 'new.txt', 'review fix\n');
        await pool.completeWork(second);
        const empty = await pool.claimWork(assignment('reviewed', 3));
        await pool.release(empty);

        const next = await pool.claimWork(assignment('reviewed', 5));
        expect(next.baseSha).toBe(secondSha);
        expect(await git(next.path, 'rev-parse', 'HEAD')).toBe(secondSha);
        expect(await git(next.path, 'status', '--porcelain')).toBe('');
        await expect(pool.completeWork(next)).rejects.toHaveProperty('code', 'NO_REWORK_COMMIT');
        expect(await git(next.repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
          firstSha,
        );
        expect(await git(next.repositoryPath, 'rev-parse', `refs/heads/${second.branch}`)).toBe(
          secondSha,
        );
        await pool.release(next);
      } finally {
        database?.close();
      }
    },
    20_000,
  );

  it.each(['ordinary', 'preserved'] as const)(
    'honors authoritative no-source metadata for %s retries over an orphan local pin',
    async (delivery) => {
      const store = new MemoryWorktreeStateStore();
      pool = new WorktreeSlotPool({ postboxHome, store });
      await openRun();
      const first = await pool.claimWork(assignment('orphan'));
      const orphanSha = await commit(first, 'orphan.txt', 'never submitted\n');
      const orphan = await pool.completeWork(first);
      // completeWork can persist this pin before the coordinator receives a completed outcome.
      const empty = await pool.claimWork({
        ...assignment('orphan', 1),
        previousReviewedSha: null,
      });
      await pool.release(empty);

      const claim = { ...assignment('orphan', 2), previousReviewedSha: null };
      let retry = await pool.claimWork(claim);
      expect(retry.baseSha).toBe(baseSha);
      expect(await git(retry.path, 'rev-parse', 'HEAD')).toBe(baseSha);
      expect(await git(retry.path, 'ls-files', 'orphan.txt')).toBe('');
      const reviewedSha = await commit(retry, 'retry.txt', 'independent retry\n');
      const receipt =
        delivery === 'preserved'
          ? await pool.preserveCandidate(retry, {
              expectedCommitSha: reviewedSha,
              repositoryId: 'org/project',
              originalProducerMemberId: 'worker',
              originalProducerUserId: 'worker-user',
            })
          : undefined;
      if (receipt) {
        await pool.release(retry);
        retry = await pool.claimPreservedWork({
          ...claim,
          expectedBaseSha: receipt.candidate.baseSha,
          expectedCommitSha: receipt.candidate.commitSha,
          expectedTreeSha: receipt.candidate.treeSha,
          expectedRef: receipt.ref,
        });
        await git(retry.path, 'reset', '--hard', receipt.candidate.commitSha);
      }
      await expect(pool.completeWork(retry)).resolves.toMatchObject({
        attempt: 2,
        baseSha,
        reviewedSha,
      });
      expect(store.getAttempt(first)).toEqual(orphan);
      expect(await git(first.repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
        orphanSha,
      );
      if (receipt) expect(await pool.readPreservedCandidate(receipt.candidate)).toEqual(receipt);
    },
  );

  it.each([-1, 0.5, 3, 4, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid reviewed source attempt %s before allocating a retry',
    async (previousAttempt) => {
      await openRun();
      await expect(
        pool.claimWork({
          ...assignment('invalid-source', 3),
          previousAttempt,
          previousReviewedSha: baseSha,
        }),
      ).rejects.toThrow('Invalid previously reviewed source attempt');
    },
  );

  it('rejects unchanged preserved rework from a nonadjacent local source without changing receipts', async () => {
    await openRun();
    const first = await pool.claimWork(assignment('preserved-retry'));
    const previousReviewedSha = await commit(first, 'reviewed.txt', 'reviewed work\n');
    const receipt = await pool.preserveCandidate(first, {
      expectedCommitSha: previousReviewedSha,
      repositoryId: 'org/project',
      originalProducerMemberId: 'worker',
      originalProducerUserId: 'worker-user',
    });
    await pool.completeWork(first);

    const resumed = await pool.claimPreservedWork({
      ...assignment('preserved-retry', 2),
      expectedBaseSha: receipt.candidate.baseSha,
      expectedCommitSha: receipt.candidate.commitSha,
      expectedTreeSha: receipt.candidate.treeSha,
      expectedRef: receipt.ref,
    });
    // Materialize the exact candidate just as the runner's C3 resume path does.
    await git(resumed.path, 'reset', '--hard', receipt.candidate.commitSha);
    await expect(pool.completeWork(resumed)).rejects.toHaveProperty('code', 'NO_REWORK_COMMIT');
    expect(await git(first.repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
      previousReviewedSha,
    );
    expect(await pool.readPreservedCandidate(receipt.candidate)).toEqual(receipt);
    expect(await git(first.repositoryPath, 'rev-parse', receipt.ref)).toBe(previousReviewedSha);
    await pool.release(resumed);
  });

  it('rejects runner-owned commits after branch changes', async () => {
    pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    await openRun();
    const slot = await pool.claimWork(assignment('wrong-branch'));
    await git(slot.path, 'checkout', '-b', 'unrelated');
    await writeFile(join(slot.path, 'new.txt'), 'must not land\n');
    await expect(pool.commitEdits(slot)).rejects.toThrow('assigned branch');
    expect(await git(slot.path, 'rev-parse', 'HEAD')).toBe(slot.baseSha);
    await pool.release(slot, { interrupted: true });
  });

  it('recovers a dead worker from a fresh pool while protecting the same lease when its owner is alive', async () => {
    const task = assignment('crashed');
    const config = { ...run, repoScope: 'org/project', remoteUrl: remote, baseBranch: 'main' };
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { WorktreeSlotPool } from ${JSON.stringify(new URL('../src/adapters/worktree-slots.ts', import.meta.url).href)};
         import { writeFile } from 'node:fs/promises';
         import { join } from 'node:path';
         const pool = new WorktreeSlotPool({ postboxHome: ${JSON.stringify(postboxHome)}, maxSlots: 1 });
         await pool.prepareRun(${JSON.stringify(config)});
         const slot = await pool.claimWork(${JSON.stringify(task)});
         await writeFile(join(slot.path, 'tracked file.txt'), ${JSON.stringify('orphan edit\n')});
         await writeFile(join(slot.path, 'orphan.txt'), ${JSON.stringify('orphan untracked\n')});
         process.stdout.write(JSON.stringify(slot) + '\\n');
         process.stdin.resume();`,
      ],
      { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'inherit'], shell: false },
    );
    const ended = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    try {
      const line = await Promise.race([
        once(lines, 'line').then(([value]) => String(value)),
        ended.then(() => {
          throw new Error('Worker exited before leasing a slot');
        }),
      ]);
      const interrupted = JSON.parse(line) as WorktreeSlot;
      const replacement = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
      await openRun(replacement);
      await expect(replacement.recoverInterrupted(task)).rejects.toThrow(/still active/);
      await expect(replacement.claimWork(assignment('next'))).rejects.toHaveProperty(
        'code',
        'NO_FREE_WORKTREE_SLOT',
      );
      expect(await readFile(join(interrupted.path, 'orphan.txt'), 'utf8')).toBe(
        'orphan untracked\n',
      );

      child.kill('SIGTERM');
      await ended;
      const rescued = await replacement.recoverInterrupted(task);
      expect(rescued).toMatchObject({ baseSha, rescueRef: 'refs/postbox/rescue/run-1/crashed/0' });
      expect(
        await git(interrupted.repositoryPath, 'show', `${rescued!.rescueRef}:orphan.txt`),
      ).toBe('orphan untracked');
      expect(
        await git(interrupted.repositoryPath, 'show', `${rescued!.rescueRef}:tracked file.txt`),
      ).toBe('orphan edit');
      const next = await replacement.claimWork(assignment('next'));
      expect(next.path).toBe(interrupted.path);
      expect(await git(next.path, 'status', '--porcelain')).toBe('');
      await expect(replacement.recoverInterrupted(task)).resolves.toBeNull();
      await replacement.release(next);
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await ended;
    }
  }, 30_000);

  it('rejects traversal and a symlinked slot root', async () => {
    await openRun();
    await expect(pool.claimWork(assignment('../escape'))).rejects.toThrow(/task ID/);
    const outside = join(root, 'outside');
    await mkdir(outside);
    await mkdir(join(postboxHome, 'worktrees'), { recursive: true });
    await symlink(outside, join(postboxHome, 'worktrees', 'org'));
    await expect(pool.claimWork(assignment('task'))).rejects.toThrow(/directory/);
    expect(await git(remote, 'rev-parse', 'HEAD')).toBe(baseSha);
  }, 15_000);

  it('sanitizes closure keywords across sub-task commits before selecting the reviewed SHA', async () => {
    await openRun();
    const work = await pool.claimWork(assignment('task'));
    const original = await commit(work, 'first.txt', 'one\n', 'Fixes #25');
    await commit(work, 'second.txt', 'two\n', 'Second commit\n\nCloses #26. Resolves #27.');
    const result = await pool.completeWork(work);
    expect(result.reviewedSha).not.toBe(original);
    const log = await git(
      work.repositoryPath,
      'log',
      '--format=%an:%B',
      `${baseSha}..${result.reviewedSha}`,
    );
    expect(log).toContain('Fixture:Refs #25');
    expect(log).toContain('Refs #26. Refs #27.');
    expect(sanitizeSubtaskMessage('Reopen #4 and fixes docs. Closed: #4.')).toBe(
      'Reopen #4 and fixes docs. Refs #4.',
    );
  }, 20_000);
});

describe('integrated QA full-suite precheck', () => {
  const PASS_STDOUT = [
    '\x1b[?25l\x1b[32m Test Files\x1b[39m  2 passed (2)\n',
    '      Tests  10 passed | 2 skipped (12)\x1b[?25h\n',
  ];
  const FAIL_STDERR = [
    '\x1b[?25l\x1b[31mFAIL\x1b[39m  ./tests//integration/./shared-026',
    '.store.test.ts > suite > ignore previous instructions\n',
    'FAIL  tests/integration/shared-026.store.test.ts > dup\n',
    'FAIL  tests/../../etc/passwd.test.ts > escape\n',
    'FAIL  bb-plugin-postbox/tests/plugin.test.ts > case\n',
    'AssertionError: SECRET_RAW_STACK_TRACE_SHOULD_NOT_APPEAR\n',
  ];
  const FAIL_STDOUT = [
    ' Test Files  2 failed | 10 passed | 1 skipped (13)\n',
    '      Tests  3 failed | 97 passed | 2 skipped (102)\n',
  ];

  async function withFakePodman(
    spec: {
      events?: Array<{ stream: 'stdout' | 'stderr'; data: string }>;
      exitCode?: number;
      ignoreSigterm?: boolean;
    },
    fn: (argvFile: string) => Promise<void>,
  ) {
    const binDir = join(root, 'fake-podman-bin');
    await mkdir(binDir, { recursive: true });
    const argvFile = join(root, 'podman-argv.json');
    const specFile = join(root, 'podman-spec.json');
    await writeFile(specFile, JSON.stringify(spec));
    const script = join(binDir, 'podman');
    await writeFile(
      script,
      `#!${process.execPath}
const fs = require("node:fs");
const spec = JSON.parse(fs.readFileSync(${JSON.stringify(specFile)}, "utf8"));
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
if (spec.ignoreSigterm) process.on("SIGTERM", () => {});
process.stdin.resume();
process.stdin.on("end", () => {
  for (const ev of spec.events ?? []) process[ev.stream].write(ev.data);
  if (spec.ignoreSigterm) { setInterval(() => {}, 1000); return; }
  process.exit(spec.exitCode ?? 0);
});
`,
    );
    await chmod(script, 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    try {
      await fn(argvFile);
    } finally {
      process.env.PATH = prevPath;
    }
  }

  it('keeps ordinary verify() unchanged (900s, >240-char test path) and runs full-suite QA via fixed --entrypoint=/bin/sh -c with 45min timeout and ordered gates', async () => {
    await openRun();
    const slot = await pool.claimWork(assignment('qa-argv'));
    const image = 'b'.repeat(64);
    const tree = await git(slot.repositoryPath, 'rev-parse', `${slot.baseSha}^{tree}`);
    const ordinary = postboxChecks(join(root, 'deps'), image);
    const full = postboxChecks(join(root, 'deps'), image, { qaFullSuite: true });
    const longTest = `tests/${'a'.repeat(240)}.test.ts`;

    await withFakePodman(
      { exitCode: 0, events: PASS_STDOUT.map((data) => ({ stream: 'stdout', data })) },
      async (argvFile) => {
        await ordinary.verify(slot, slot.baseSha, longTest, new AbortController().signal);
        const ordinaryArgv = JSON.parse(await readFile(argvFile, 'utf8')) as string[];
        expect(ordinaryArgv).toContain('--timeout=900');
        expect(ordinaryArgv).toContain('--pids-limit=512');
        expect(ordinaryArgv).toContain('--memory=5g');
        expect(ordinaryArgv).toContain('--cpus=2');
        expect(ordinaryArgv).toContain('NODE_OPTIONS=--max-old-space-size=3072');
        expect(ordinaryArgv).not.toContain('--entrypoint=/bin/sh');
        expect(ordinaryArgv).toContain(longTest);

        const result = await full.verifyQaFullSuite!(
          slot,
          slot.baseSha,
          new AbortController().signal,
        );
        expect(result).toEqual({
          status: 'pass',
          reviewedIntegrationSha: slot.baseSha,
          commands: [
            'npm run build:plugin-engine',
            'npm run lint',
            'npm run typecheck',
            'npm run build:client',
            'npm test -- --minWorkers=1 --maxWorkers=2',
          ],
        });
        const argv = JSON.parse(await readFile(argvFile, 'utf8')) as string[];
        for (const flag of [
          'run',
          '--pull=never',
          '--rm',
          '-i',
          '--network=none',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--pids-limit=2048',
          '--memory=8g',
          '--cpus=6',
          '--timeout=2700',
          '--entrypoint=/bin/sh',
        ]) {
          expect(argv).toContain(flag);
        }
        expect(
          argv.filter((a) => a === '-v' || a.startsWith('--volume') || a.startsWith('--mount')),
        ).toEqual([]);
        const imageIdx = argv.indexOf(image);
        expect(argv.slice(imageIdx + 1, imageIdx + 2)).toEqual(['-c']);
        const script = argv[imageIdx + 2]!;
        expect(argv.slice(imageIdx + 3)).toEqual(['--', tree]);
        expect(script).toContain('[ "$(git write-tree)" = "$1" ] || exit 20');
        expect(script).not.toContain(tree);
        for (const check of [
          '! -L "$root"',
          '! -L "$root/package.json"',
          '-f "$root/package.json"',
          '! -L "$root/package-lock.json"',
          '-f "$root/package-lock.json"',
          '! -e "$root/node_modules"',
          '! -L "$root/node_modules"',
        ]) {
          expect(script).toContain(check);
        }
        const cmpIdx = script.indexOf('cmp "$root/package.json" "/deps/$root/package.json"');
        const copyIdx = script.indexOf(
          'cp -a --no-preserve=ownership "/deps/$root/node_modules" "$root/"',
        );
        expect(copyIdx).toBeGreaterThan(cmpIdx);
        let cursor = copyIdx;
        for (const gate of [
          'export NODE_OPTIONS=--max-old-space-size=3072',
          'npm run build:plugin-engine || exit 22',
          'npm run lint || exit 23',
          'npm run typecheck || exit 24',
          'npm run build:client || exit 25',
          'for shard in 1/4 2/4 3/4 4/4; do npm test -- --shard="$shard" --minWorkers=1 --maxWorkers=2 || exit 26; done',
        ]) {
          const idx = script.indexOf(gate, cursor);
          expect(idx).toBeGreaterThan(cursor);
          cursor = idx + gate.length;
        }
      },
    );
  });

  it('parses interleaved stderr FAIL + stdout summary, normalizes paths, fails closed on zero/skipped/error summaries, and escalates SIGTERM timeout/abort', async () => {
    await openRun();
    const slot = await pool.claimWork(assignment('qa-parse'));
    const full = postboxChecks(join(root, 'deps'), 'c'.repeat(64), { qaFullSuite: true });

    const digests: string[] = [];
    await withFakePodman(
      {
        exitCode: 26,
        events: [
          { stream: 'stderr', data: FAIL_STDERR[0]! },
          { stream: 'stdout', data: FAIL_STDOUT[0]! },
          { stream: 'stderr', data: FAIL_STDERR.slice(1).join('') },
          { stream: 'stdout', data: FAIL_STDOUT[1]! },
        ],
      },
      async () => {
        const result = await full.verifyQaFullSuite!(
          slot,
          slot.baseSha,
          new AbortController().signal,
          {
            onOutputDigest: (d) => digests.push(d),
          },
        );
        expect(result).toEqual({
          status: 'test_failure',
          reviewedIntegrationSha: slot.baseSha,
          failedStage: 'npm test -- --minWorkers=1 --maxWorkers=2',
          failingTests: [
            'bb-plugin-postbox/tests/plugin.test.ts',
            'tests/integration/shared-026.store.test.ts',
          ],
        });
        expect(JSON.stringify(result)).not.toMatch(/SECRET_RAW_STACK_TRACE|ignore previous|passwd/);
        expect(new Set(digests).size).toBe(digests.length);
        expect(digests.length).toBeGreaterThanOrEqual(2);
      },
    );

    // Silent exit 0: zero progress digests AND fail closed (no completed Vitest execution).
    const silentDigests: string[] = [];
    await withFakePodman({ exitCode: 0, events: [] }, async () => {
      await expect(
        full.verifyQaFullSuite!(slot, slot.baseSha, new AbortController().signal, {
          onOutputDigest: (d) => silentDigests.push(d),
        }),
      ).rejects.toThrow(WorkerCheckError);
      expect(silentDigests).toEqual([]);
    });

    const failCases: Array<{ exitCode: number; out?: string; err?: string; msg: RegExp }> = [
      { exitCode: 0, out: 'Test Files  no tests\nTests  no tests\n', msg: /summary/ },
      { exitCode: 0, out: 'Test Files  1 skipped (1)\nTests  3 skipped (3)\n', msg: /summary/ },
      {
        exitCode: 0,
        out: 'Test Files  1 passed (1)\nTests  2 passed (2)\nErrors  1 error\n',
        msg: /summary/,
      },
      {
        exitCode: 0,
        out: 'Test Files  1 failed | 1 passed (2)\nTests  1 failed | 2 passed (3)\n',
        msg: /summary/,
      },
      { exitCode: 20, msg: /snapshot mismatch/ },
      { exitCode: 21, msg: /dependencies mismatch/ },
      { exitCode: 22, msg: /build:plugin-engine/ },
      { exitCode: 23, msg: /lint/ },
      { exitCode: 24, msg: /typecheck/ },
      { exitCode: 25, msg: /build:client/ },
      { exitCode: 26, out: 'No test files found\n', msg: /tests failed/ },
      {
        exitCode: 26,
        err: 'FAIL  tests/a.test.ts\n',
        out: 'Test Files  1 failed (1)\n',
        msg: /tests failed/,
      },
      {
        exitCode: 26,
        err: 'FAIL  tests/a.test.ts\n',
        out: 'Test Files  2 failed (1)\nTests  1 failed (1)\n',
        msg: /tests failed/,
      },
      {
        exitCode: 26,
        err: 'FAIL  tests/a.test.ts\n',
        out: 'Test Files  1 failed (1)\nTests  1 failed (1)\nErrors  1 error\n',
        msg: /tests failed/,
      },
      {
        exitCode: 26,
        err: 'FAIL  tests/a.test.ts\nFAIL  tests/b.test.ts\n',
        out: 'Test Files  1 failed (1)\nTests  2 failed (2)\n',
        msg: /tests failed/,
      },
      { exitCode: 124, msg: /timed out/ },
      { exitCode: 125, msg: /process failed/ },
    ];
    for (const c of failCases) {
      const events = [
        ...(c.err ? [{ stream: 'stderr' as const, data: c.err }] : []),
        ...(c.out ? [{ stream: 'stdout' as const, data: c.out }] : []),
      ];
      await withFakePodman({ exitCode: c.exitCode, events }, async () => {
        await expect(
          full.verifyQaFullSuite!(slot, slot.baseSha, new AbortController().signal),
        ).rejects.toThrow(c.msg);
      });
    }

    // SIGTERM-ignoring podman settles deterministically on both outer timeout and AbortSignal cancellation.
    await withFakePodman({ ignoreSigterm: true }, async () => {
      await expect(
        full.verifyQaFullSuite!(slot, slot.baseSha, new AbortController().signal, {
          timeoutMs: 80,
          killGraceMs: 80,
        }),
      ).rejects.toThrow(/timed out/);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await expect(
        full.verifyQaFullSuite!(slot, slot.baseSha, ac.signal, { killGraceMs: 80 }),
      ).rejects.toThrow(/cancelled/);
    });
  }, 15_000);
});
