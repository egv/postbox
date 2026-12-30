import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as guards from '../src/adapters/git-guards';
import {
  MemoryWorktreeStateStore,
  WorktreeSlotPool,
  type WorktreeSlot,
} from '../src/adapters/worktree-slots';

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execute(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Peer preparation fixture',
      '-c',
      'user.email=peer@example.test',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ],
    { cwd, shell: false, timeout: 15_000 },
  );
  return stdout.trim();
}

const run = { tenantId: 'team', runId: 'downstream' };
const assignment = (taskId: string, attempt = 0) => ({ ...run, taskId, attempt });
const integrationRef = 'refs/heads/postbox/run-downstream';
let root: string;
let remote: string;
let repositoryPath: string;
let baseSha: string;
let pool: WorktreeSlotPool;
let store: MemoryWorktreeStateStore;

async function commit(cwd: string, path: string, content: string) {
  await writeFile(join(cwd, path), content);
  await git(cwd, 'add', '--', path);
  await git(cwd, 'commit', '-m', `Change ${path}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function peer(path = 'peer.txt', content = 'required peer change\n') {
  await git(remote, 'checkout', '--detach', baseSha);
  const sha = await commit(remote, path, content);
  await git(remote, 'branch', '-f', 'peer-delivery', sha);
  return sha;
}

async function accept(taskId: string, path = 'accepted.txt', content = 'accepted work\n') {
  const slot = await pool.claimWork(assignment(taskId));
  const sha = await commit(slot.path, path, content);
  await pool.completeWork(slot);
  await pool.completeReview(await pool.claimReview(assignment(taskId)), 'SHIP');
  return { slot, sha, record: store.getAttempt(assignment(taskId))! };
}

async function pin(sha: string, expectedIntegrationSha = store.getRun(run)!.integrationSha) {
  return pool.preparePeerIntegration({ ...run, satisfiedSha: sha, expectedIntegrationSha });
}

async function isAncestor(ancestor: string, descendant: string) {
  return guards.gitIsAncestor(repositoryPath, ancestor, descendant);
}

async function barePublicationRemote() {
  const bare = join(root, 'publication.git');
  await git(root, 'clone', '--bare', remote, bare);
  await git(repositoryPath, 'remote', 'set-url', 'origin', bare);
  return bare;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-peer-worktree-')));
  remote = join(root, 'remote');
  await mkdir(remote);
  await git(remote, 'init', '-b', 'main');
  baseSha = await commit(remote, 'shared.txt', 'original\n');
  const postboxHome = join(root, '.postbox');
  repositoryPath = join(postboxHome, 'repos', 'org', 'project');
  store = new MemoryWorktreeStateStore();
  pool = new WorktreeSlotPool({ postboxHome, store, maxSlots: 2 });
  await pool.prepareRun({
    ...run,
    repoScope: 'org/project',
    remoteUrl: remote,
    baseBranch: 'main',
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('peer history preparation in existing downstream worktrees', () => {
  it('recovers the losing host after two distinct speculative merges race to a bare remote', async () => {
    const accepted = await accept('accepted');
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    await git(repositoryPath, 'push', 'origin', `${accepted.sha}:${integrationRef}`);
    const secondHome = join(root, 'second-host');
    const secondRepository = join(secondHome, 'repos', 'org', 'project');
    const secondStore = new MemoryWorktreeStateStore();
    let second = new WorktreeSlotPool({ postboxHome: secondHome, store: secondStore });
    const configuration = {
      ...run,
      repoScope: 'org/project',
      remoteUrl: bare,
      baseBranch: 'main',
      baseSha,
    };
    await second.prepareRun(configuration);
    const plan = guards.planReviewedIntegration;
    vi.spyOn(guards, 'planReviewedIntegration').mockImplementation(async (cwd, tip, sha) => {
      const result = await plan(cwd, tip, sha);
      if (result.kind !== 'integrated') return result;
      const tree = await git(cwd, 'rev-parse', `${result.integrationSha}^{tree}`);
      const timestamp = cwd === repositoryPath ? '2026-01-01T00:00:00Z' : '2026-01-01T00:00:01Z';
      const { stdout } = await execute(
        'git',
        [
          '-c',
          'user.name=Peer preparation fixture',
          '-c',
          'user.email=peer@example.test',
          '-c',
          'commit.gpgSign=false',
          'commit-tree',
          tree,
          '-p',
          tip,
          '-p',
          sha,
          '-m',
          'Concurrent peer merge',
        ],
        { cwd, env: { ...process.env, GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp } },
      );
      return { kind: 'integrated', integrationSha: stdout.trim() };
    });
    const input = { ...run, satisfiedSha, expectedIntegrationSha: accepted.sha, stageOnly: true };
    const winner = await pool.preparePeerIntegration(input);
    const loser = await second.preparePeerIntegration(input);
    expect(winner.integrationSha).not.toBe(loser.integrationSha);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(accepted.sha);
    expect(await git(secondRepository, 'rev-parse', integrationRef)).toBe(accepted.sha);
    expect(store.getRun(run)?.integrationSha).toBe(accepted.sha);
    expect(secondStore.getRun(run)?.integrationSha).toBe(accepted.sha);
    second = new WorktreeSlotPool({ postboxHome: secondHome, store: secondStore });
    await second.prepareRun(configuration);
    expect(await second.preparePeerIntegration(input)).toEqual(loser);
    await pool.publishPeerIntegration(
      { ...run, integratedSha: winner.integrationSha },
      async () => {},
    );
    await expect(
      second.publishPeerIntegration(
        { ...run, integratedSha: loser.integrationSha },
        async () => {},
      ),
    ).rejects.toThrow();

    await expect(second.prepareRun(configuration)).resolves.toMatchObject({
      integrationSha: winner.integrationSha,
    });
    expect(await git(secondRepository, 'rev-parse', integrationRef)).toBe(winner.integrationSha);
    expect(secondStore.getRun(run)?.integrationSha).toBe(winner.integrationSha);
    expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
    const dependent = await second.claimWork({
      ...assignment('dependent'),
      requiredPeerShas: [satisfiedSha],
    });
    expect(await readFile(join(dependent.path, 'accepted.txt'), 'utf8')).toBe('accepted work\n');
    expect(await readFile(join(dependent.path, 'peer.txt'), 'utf8')).toBe('required peer change\n');
    await second.release(dependent);
  });

  it('adopts staged history after a lost push acknowledgment and replays its exact prepared commit', async () => {
    const accepted = await accept('accepted');
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    await git(repositoryPath, 'push', 'origin', `${accepted.sha}:${integrationRef}`);
    const input = { ...run, satisfiedSha, expectedIntegrationSha: accepted.sha, stageOnly: true };
    const prepared = await pool.preparePeerIntegration(input);
    expect(store.getRun(run)?.integrationSha).toBe(accepted.sha);
    const runGit = guards.runGit;
    let lost = false;
    vi.spyOn(guards, 'runGit').mockImplementation(async (cwd, args, options) => {
      const result = await runGit(cwd, args, options);
      if (args[0] === 'push' && !lost) {
        lost = true;
        throw new Error('push acknowledgement lost');
      }
      return result;
    });

    await pool.publishPeerIntegration(
      { ...run, integratedSha: prepared.integrationSha },
      async () => {},
    );

    expect(await git(bare, 'rev-parse', integrationRef)).toBe(prepared.integrationSha);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(prepared.integrationSha);
    expect(store.getRun(run)?.integrationSha).toBe(prepared.integrationSha);
    expect(await pool.preparePeerIntegration(input)).toEqual(prepared);
    expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
  });

  it('keeps rejecting genuine accepted-history divergence after a staged publication loses', async () => {
    const accepted = await accept('accepted');
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    await git(repositoryPath, 'push', 'origin', `${accepted.sha}:${integrationRef}`);
    const prepared = await pool.preparePeerIntegration({
      ...run,
      satisfiedSha,
      expectedIntegrationSha: accepted.sha,
      stageOnly: true,
    });
    const extra = await accept('later-accepted', 'later.txt', 'accepted after staging\n');
    await git(repositoryPath, 'push', 'origin', `${prepared.integrationSha}:${integrationRef}`);

    await expect(
      pool.publishPeerIntegration(
        { ...run, integratedSha: prepared.integrationSha },
        async () => {},
      ),
    ).rejects.toThrow();
    await expect(
      new WorktreeSlotPool({ postboxHome: join(root, '.postbox'), store }).prepareRun({
        ...run,
        repoScope: 'org/project',
        remoteUrl: bare,
        baseBranch: 'main',
      }),
    ).rejects.toThrow('diverged');
    expect(store.getRun(run)?.integrationSha).toBe(extra.sha);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(extra.sha);
    expect(store.getAttempt(assignment('later-accepted'))).toEqual(extra.record);
  });

  it('publishes the exact prepared tip to a bare remote and replays without changing attempts', async () => {
    const accepted = await accept('accepted');
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    const integrated = await pin(satisfiedSha);
    const before = store.getRun(run);
    const authorize = vi.fn(async () => {});

    await pool.publishPeerIntegration(
      { ...run, integratedSha: integrated.integrationSha },
      authorize,
    );
    await pool.publishPeerIntegration(
      { ...run, integratedSha: integrated.integrationSha },
      authorize,
    );

    expect(authorize).toHaveBeenCalledTimes(2);
    expect(await git(bare, 'rev-parse', integrationRef)).toBe(integrated.integrationSha);
    expect(await isAncestor(accepted.sha, integrated.integrationSha)).toBe(true);
    expect(await isAncestor(satisfiedSha, integrated.integrationSha)).toBe(true);
    expect(store.getRun(run)).toEqual(before);
    expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
  });

  it('recovers a lost push acknowledgement by observing the prepared SHA on the bare remote', async () => {
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    await pin(satisfiedSha);
    const runGit = guards.runGit;
    let lost = false;
    vi.spyOn(guards, 'runGit').mockImplementation(async (cwd, args, options) => {
      const result = await runGit(cwd, args, options);
      if (args[0] === 'push' && !lost) {
        lost = true;
        throw new Error('push acknowledgement lost');
      }
      return result;
    });

    await expect(
      pool.publishPeerIntegration({ ...run, integratedSha: satisfiedSha }, async () => {}),
    ).resolves.toBeUndefined();

    expect(lost).toBe(true);
    expect(await git(bare, 'rev-parse', integrationRef)).toBe(satisfiedSha);
    expect(store.getRun(run)?.integrationSha).toBe(satisfiedSha);
  });

  it('does not replace incompatible remote history when publishing a prepared peer', async () => {
    const satisfiedSha = await peer();
    const competing = await peer('competing.txt', 'another writer\n');
    const bare = await barePublicationRemote();
    await pin(satisfiedSha);
    await git(bare, 'update-ref', integrationRef, competing);
    const before = store.getRun(run);

    await expect(
      pool.publishPeerIntegration({ ...run, integratedSha: satisfiedSha }, async () => {}),
    ).rejects.toThrow();

    expect(await git(bare, 'rev-parse', integrationRef)).toBe(competing);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(satisfiedSha);
    expect(store.getRun(run)).toEqual(before);
  });

  it('rechecks the local prepared tip after publication authorization', async () => {
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    await pin(satisfiedSha);
    const before = store.getRun(run);

    await expect(
      pool.publishPeerIntegration({ ...run, integratedSha: satisfiedSha }, async () => {
        await git(repositoryPath, 'update-ref', integrationRef, baseSha, satisfiedSha);
      }),
    ).rejects.toThrow();

    expect(await guards.optionalGitRef(bare, integrationRef)).toBeNull();
    expect(store.getRun(run)).toEqual(before);
  });

  it('does not publish when coordinator authorization is rejected', async () => {
    const satisfiedSha = await peer();
    const bare = await barePublicationRemote();
    await pin(satisfiedSha);

    await expect(
      pool.publishPeerIntegration({ ...run, integratedSha: satisfiedSha }, async () => {
        throw new Error('peer requirement changed');
      }),
    ).rejects.toThrow('peer requirement changed');

    expect(await guards.optionalGitRef(bare, integrationRef)).toBeNull();
  });

  it('fetches and fast-forwards to the exact pin after its delivery branch advances', async () => {
    const satisfiedSha = await peer();
    const later = await commit(remote, 'later.txt', 'not part of the pin\n');
    await git(remote, 'branch', '-f', 'peer-delivery', later);
    expect(await guards.optionalGitRef(repositoryPath, satisfiedSha)).toBeNull();
    const fetches = vi.spyOn(guards, 'runGit');

    await expect(pin(satisfiedSha)).resolves.toEqual({
      kind: 'integrated',
      integrationSha: satisfiedSha,
    });

    expect(
      fetches.mock.calls.some(([, args]) => args[0] === 'fetch' && args.includes(satisfiedSha)),
    ).toBe(true);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(satisfiedSha);
    expect(await git(repositoryPath, 'ls-tree', '--name-only', integrationRef)).not.toContain(
      'later.txt',
    );
    expect(store.getRun(run)).toMatchObject({ baseSha, integrationSha: satisfiedSha });
    const slot = await pool.claimWork({
      ...assignment('dependent'),
      requiredPeerShas: [satisfiedSha],
    });
    expect(slot.baseSha).toBe(satisfiedSha);
    expect(await readFile(join(slot.path, 'peer.txt'), 'utf8')).toBe('required peer change\n');
    await pool.release(slot);
  });

  it('merges a peer with accepted history without changing occupied worktrees or attempt refs', async () => {
    const accepted = await accept('accepted');
    const occupied = await pool.claimWork(assignment('occupied'));
    await writeFile(join(occupied.path, 'scratch.txt'), 'uncommitted work\n');
    const occupiedRecord = store.getAttempt(assignment('occupied'));
    const status = await git(occupied.path, 'status', '--porcelain');
    const satisfiedSha = await peer();

    const result = await pin(satisfiedSha, accepted.sha);

    expect(result.kind).toBe('integrated');
    expect(await git(repositoryPath, 'show', '-s', '--format=%P', result.integrationSha)).toBe(
      `${accepted.sha} ${satisfiedSha}`,
    );
    expect(await isAncestor(accepted.sha, result.integrationSha)).toBe(true);
    expect(await isAncestor(satisfiedSha, result.integrationSha)).toBe(true);
    expect(store.getRun(run)).toMatchObject({ baseSha, integrationSha: result.integrationSha });
    expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
    expect(await git(repositoryPath, 'rev-parse', `refs/heads/${accepted.slot.branch}`)).toBe(
      accepted.sha,
    );
    expect(store.getAttempt(assignment('occupied'))).toEqual(occupiedRecord);
    expect(await git(occupied.path, 'rev-parse', 'HEAD')).toBe(accepted.sha);
    expect(await git(occupied.path, 'status', '--porcelain')).toBe(status);
    expect(await readFile(join(occupied.path, 'scratch.txt'), 'utf8')).toBe('uncommitted work\n');
    await pool.verifySlot(occupied);
    await rm(join(occupied.path, 'scratch.txt'));
    await pool.release(occupied);
  });

  it('replays an already-applied ancestor pin despite a stale expected tip without rewriting state', async () => {
    const satisfiedSha = await peer();
    await pin(satisfiedSha);
    const accepted = await accept('after-peer');
    store.saveRun({ ...store.getRun(run)!, updatedAt: '2000-01-01T00:00:00.000Z' });
    const before = store.getRun(run);
    const plan = vi.spyOn(guards, 'planReviewedIntegration');

    await expect(pin(satisfiedSha, baseSha)).resolves.toEqual({
      kind: 'integrated',
      integrationSha: accepted.sha,
    });

    expect(store.getRun(run)).toEqual(before);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(accepted.sha);
    expect(plan).not.toHaveBeenCalled();
  });

  it('serializes competing preparations and recognizes the second application by ancestry', async () => {
    const satisfiedSha = await peer();
    const results = await Promise.all([pin(satisfiedSha, baseSha), pin(satisfiedSha, baseSha)]);
    expect(results).toEqual([
      { kind: 'integrated', integrationSha: satisfiedSha },
      { kind: 'integrated', integrationSha: satisfiedSha },
    ]);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(satisfiedSha);
  });

  it.each(['missing', 'tree', 'tag', 'invalid'] as const)(
    'rejects a %s peer pin without changing branch or state',
    async (kind) => {
      const accepted = await accept('accepted');
      const before = store.getRun(run);
      await git(remote, 'tag', '-a', 'annotated-peer', '-m', 'not an exact commit', baseSha);
      const sha =
        kind === 'missing'
          ? 'f'.repeat(40)
          : kind === 'tree'
            ? await git(repositoryPath, 'rev-parse', `${baseSha}^{tree}`)
            : kind === 'tag'
              ? await git(remote, 'rev-parse', 'refs/tags/annotated-peer')
              : 'peer-delivery';

      await expect(pin(sha)).rejects.toThrow();

      expect(store.getRun(run)).toEqual(before);
      expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
      expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(accepted.sha);
    },
  );

  it('rejects a stale expected tip when the peer is not already applied', async () => {
    const accepted = await accept('accepted');
    const satisfiedSha = await peer();
    const before = store.getRun(run);

    await expect(pin(satisfiedSha, baseSha)).rejects.toThrow();

    expect(store.getRun(run)).toEqual(before);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(accepted.sha);
  });

  it('rejects replay when its expected tip is outside the current integration history', async () => {
    const satisfiedSha = await peer();
    await pin(satisfiedSha);
    const unrelated = await peer('unrelated.txt', 'different history\n');
    await git(repositoryPath, 'fetch', '--no-tags', 'origin', unrelated);
    const before = store.getRun(run);

    await expect(pin(satisfiedSha, unrelated)).rejects.toThrow();

    expect(store.getRun(run)).toEqual(before);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(satisfiedSha);
  });

  it('uses an expected-tip update when another writer moves the branch during planning', async () => {
    const accepted = await accept('accepted');
    const concurrentSlot = await pool.claimWork(assignment('concurrent'));
    const concurrent = await commit(concurrentSlot.path, 'concurrent.txt', 'another writer\n');
    await pool.completeWork(concurrentSlot);
    const satisfiedSha = await peer();
    const before = store.getRun(run);
    const plan = guards.planReviewedIntegration;
    vi.spyOn(guards, 'planReviewedIntegration').mockImplementationOnce(async (...args) => {
      const result = await plan(...args);
      await git(repositoryPath, 'update-ref', integrationRef, concurrent, accepted.sha);
      return result;
    });

    await expect(pin(satisfiedSha, accepted.sha)).rejects.toThrow();

    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(concurrent);
    expect(store.getRun(run)).toEqual(before);
    expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
  });

  it('rejects concurrent branch movement during already-applied replay without changing stored state', async () => {
    const satisfiedSha = await peer();
    await pin(satisfiedSha);
    const concurrentSlot = await pool.claimWork(assignment('concurrent'));
    const concurrent = await commit(concurrentSlot.path, 'concurrent.txt', 'another writer\n');
    await pool.completeWork(concurrentSlot);
    const before = store.getRun(run);
    const runGit = guards.runGit;
    let moved = false;
    vi.spyOn(guards, 'runGit').mockImplementation(async (cwd, args, options) => {
      if (
        !moved &&
        cwd === repositoryPath &&
        args[0] === 'update-ref' &&
        args[1] === integrationRef
      ) {
        moved = true;
        await git(repositoryPath, 'update-ref', integrationRef, concurrent, satisfiedSha);
      }
      return runGit(cwd, args, options);
    });

    await expect(pin(satisfiedSha, baseSha)).rejects.toThrow();

    expect(moved).toBe(true);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(concurrent);
    expect(store.getRun(run)).toEqual(before);
  });

  it('rejects an externally reset integration branch that discards accepted commits even when the peer is applied', async () => {
    const satisfiedSha = await peer();
    await pin(satisfiedSha);
    const accepted = await accept('accepted-after-peer');
    const before = store.getRun(run);
    await git(repositoryPath, 'update-ref', integrationRef, satisfiedSha, accepted.sha);

    await expect(pin(satisfiedSha, satisfiedSha)).rejects.toThrow();

    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(satisfiedSha);
    expect(store.getRun(run)).toEqual(before);
    expect(store.getAttempt(assignment('accepted-after-peer'))).toEqual(accepted.record);
    expect(await git(repositoryPath, 'rev-parse', `refs/heads/${accepted.slot.branch}`)).toBe(
      accepted.sha,
    );
  });

  it('returns conflict paths while leaving the integration branch, attempts and worktrees intact', async () => {
    const accepted = await accept('accepted', 'shared.txt', 'downstream edit\n');
    const occupied = await pool.claimWork(assignment('occupied'));
    await writeFile(join(occupied.path, 'scratch.txt'), 'retain this\n');
    const before = store.getRun(run);
    const occupiedRecord = store.getAttempt(assignment('occupied'));
    const satisfiedSha = await peer('shared.txt', 'peer edit\n');

    await expect(pin(satisfiedSha, accepted.sha)).resolves.toEqual({
      kind: 'integration_conflict',
      integrationSha: accepted.sha,
      paths: ['shared.txt'],
    });

    expect(store.getRun(run)).toEqual(before);
    expect(store.getAttempt(assignment('accepted'))).toEqual(accepted.record);
    expect(store.getAttempt(assignment('occupied'))).toEqual(occupiedRecord);
    expect(await git(repositoryPath, 'rev-parse', integrationRef)).toBe(accepted.sha);
    expect(await git(occupied.path, 'rev-parse', 'HEAD')).toBe(accepted.sha);
    expect(await readFile(join(occupied.path, 'scratch.txt'), 'utf8')).toBe('retain this\n');
    expect(await git(occupied.path, 'diff', '--name-only', '--diff-filter=U')).toBe('');
    await rm(join(occupied.path, 'scratch.txt'));
    await pool.release(occupied);
  });

  it('includes required peer ancestry in ordinary rework while retaining its prior reviewed work', async () => {
    const first = await pool.claimWork(assignment('dependent'));
    const previousReviewedSha = await commit(first.path, 'dependent.txt', 'prior reviewed work\n');
    await pool.completeWork(first);
    const firstRecord = store.getAttempt(assignment('dependent'));
    const satisfiedSha = await peer();
    await pin(satisfiedSha);
    const integration = store.getRun(run);

    const retry = await pool.claimWork({
      ...assignment('dependent', 2),
      previousAttempt: 0,
      previousReviewedSha,
      requiredPeerShas: [satisfiedSha],
    });

    expect(await isAncestor(previousReviewedSha, retry.baseSha)).toBe(true);
    expect(await isAncestor(satisfiedSha, retry.baseSha)).toBe(true);
    expect(await readFile(join(retry.path, 'dependent.txt'), 'utf8')).toBe('prior reviewed work\n');
    expect(await readFile(join(retry.path, 'peer.txt'), 'utf8')).toBe('required peer change\n');
    expect(store.getRun(run)).toEqual(integration);
    expect(store.getAttempt(assignment('dependent'))).toEqual(firstRecord);
    expect(await git(repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
      previousReviewedSha,
    );
    await expect(pool.completeWork(retry)).rejects.toThrow();
    const reviewedSha = await commit(retry.path, 'dependent.txt', 'prior work with revision\n');
    await expect(pool.completeWork(retry)).resolves.toMatchObject({
      baseSha: retry.baseSha,
      reviewedSha,
    });
  });

  it('rejects required-peer rework conflicts before allocating or changing historical refs', async () => {
    const first = await pool.claimWork(assignment('dependent'));
    const previousReviewedSha = await commit(first.path, 'shared.txt', 'previous worker edit\n');
    await pool.completeWork(first);
    const firstRecord = store.getAttempt(assignment('dependent'));
    const satisfiedSha = await peer('shared.txt', 'peer edit\n');
    await pin(satisfiedSha);
    const before = store.getRun(run);

    await expect(
      pool.claimWork({
        ...assignment('dependent', 1),
        previousReviewedSha,
        requiredPeerShas: [satisfiedSha],
      }),
    ).rejects.toMatchObject({
      code: 'INTEGRATION_CONFLICT',
      integration: {
        kind: 'integration_conflict',
        integrationSha: satisfiedSha,
        paths: ['shared.txt'],
      },
    });

    expect(store.getRun(run)).toEqual(before);
    expect(store.getAttempt(assignment('dependent'))).toEqual(firstRecord);
    expect(store.getAttempt(assignment('dependent', 1))).toBeUndefined();
    expect(
      await guards.optionalGitRef(repositoryPath, 'refs/heads/postbox/downstream/dependent/a1'),
    ).toBeNull();
    expect(await git(repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
      previousReviewedSha,
    );
    const next = await pool.claimWork(assignment('unrelated'));
    expect(next.baseSha).toBe(satisfiedSha);
    await pool.release(next);
  });

  it('rejects claims whose required peer is unavailable or absent from the integration history', async () => {
    const satisfiedSha = await peer();
    await git(repositoryPath, 'fetch', '--no-tags', 'origin', satisfiedSha);
    for (const requiredSha of [satisfiedSha, 'f'.repeat(40), 'peer-delivery']) {
      await expect(
        pool.claimWork({
          ...assignment('dependent'),
          requiredPeerShas: [requiredSha],
        }),
      ).rejects.toThrow();
      expect(store.getAttempt(assignment('dependent'))).toBeUndefined();
      expect(
        await guards.optionalGitRef(repositoryPath, 'refs/heads/postbox/downstream/dependent/a0'),
      ).toBeNull();
    }
    expect(store.getRun(run)).toMatchObject({ baseSha, integrationSha: baseSha });
  });

  it.each([false, true])(
    'keeps preserved candidates exact with required peer included=%s',
    async (includesPeer) => {
      const satisfiedSha = await peer();
      if (includesPeer) await pin(satisfiedSha);
      const first = await pool.claimWork(assignment('candidate'));
      const commitSha = await commit(first.path, 'candidate.txt', 'immutable candidate\n');
      const receipt = await pool.preserveCandidate(first, {
        expectedCommitSha: commitSha,
        repositoryId: 'org/project',
        originalProducerMemberId: 'worker',
        originalProducerUserId: 'worker-user',
      });
      await pool.release(first);
      if (!includesPeer) await pin(satisfiedSha);
      const record = store.getAttempt(assignment('candidate'));
      const state = store.getRun(run);
      const claim = pool.claimPreservedWork({
        ...assignment('candidate'),
        requiredPeerShas: [satisfiedSha],
        expectedBaseSha: receipt.candidate.baseSha,
        expectedCommitSha: receipt.candidate.commitSha,
        expectedTreeSha: receipt.candidate.treeSha,
        expectedRef: receipt.ref,
      });

      if (includesPeer) {
        const resumed: WorktreeSlot = await claim;
        expect(resumed.baseSha).toBe(receipt.candidate.baseSha);
        await git(resumed.path, 'reset', '--hard', receipt.candidate.commitSha);
        expect(await git(resumed.path, 'rev-parse', 'HEAD')).toBe(commitSha);
        expect(await git(resumed.path, 'rev-parse', 'HEAD^{tree}')).toBe(receipt.candidate.treeSha);
        await pool.release(resumed);
      } else {
        await expect(claim).rejects.toThrow();
        expect(store.getAttempt(assignment('candidate'))).toEqual(record);
        expect(await git(repositoryPath, 'rev-parse', `refs/heads/${first.branch}`)).toBe(
          commitSha,
        );
      }
      expect(store.getRun(run)).toEqual(state);
      expect(await pool.readPreservedCandidate(receipt.candidate)).toEqual(receipt);
      expect(await git(repositoryPath, 'rev-parse', receipt.ref)).toBe(commitSha);
    },
  );

  it('resumes an exact preserved candidate whose commit includes the peer even though its base predates it', async () => {
    const satisfiedSha = await peer();
    const first = await pool.claimWork(assignment('candidate-with-peer'));
    await commit(first.path, 'candidate.txt', 'immutable candidate work\n');
    await git(repositoryPath, 'fetch', '--no-tags', 'origin', satisfiedSha);
    await git(first.path, 'merge', '--no-ff', '--no-edit', satisfiedSha);
    const commitSha = await git(first.path, 'rev-parse', 'HEAD');
    const receipt = await pool.preserveCandidate(first, {
      expectedCommitSha: commitSha,
      repositoryId: 'org/project',
      originalProducerMemberId: 'worker',
      originalProducerUserId: 'worker-user',
    });
    await pool.release(first);
    await pin(satisfiedSha);
    const state = store.getRun(run);
    expect(receipt.candidate.baseSha).toBe(baseSha);
    expect(await isAncestor(satisfiedSha, receipt.candidate.baseSha)).toBe(false);
    expect(await isAncestor(satisfiedSha, receipt.candidate.commitSha)).toBe(true);

    const resumed = await pool.claimPreservedWork({
      ...assignment('candidate-with-peer'),
      requiredPeerShas: [satisfiedSha],
      expectedBaseSha: receipt.candidate.baseSha,
      expectedCommitSha: receipt.candidate.commitSha,
      expectedTreeSha: receipt.candidate.treeSha,
      expectedRef: receipt.ref,
    });

    expect(resumed.baseSha).toBe(baseSha);
    await git(resumed.path, 'reset', '--hard', receipt.candidate.commitSha);
    expect(await git(resumed.path, 'rev-parse', 'HEAD')).toBe(commitSha);
    expect(await git(resumed.path, 'rev-parse', 'HEAD^{tree}')).toBe(receipt.candidate.treeSha);
    expect(await readFile(join(resumed.path, 'candidate.txt'), 'utf8')).toBe(
      'immutable candidate work\n',
    );
    expect(await readFile(join(resumed.path, 'peer.txt'), 'utf8')).toBe('required peer change\n');
    expect(store.getRun(run)).toEqual(state);
    expect(await pool.readPreservedCandidate(receipt.candidate)).toEqual(receipt);
    expect(await git(repositoryPath, 'rev-parse', receipt.ref)).toBe(commitSha);
    await pool.release(resumed);
  });
});
