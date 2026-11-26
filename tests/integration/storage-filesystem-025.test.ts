import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  lstatSync,
  readdirSync,
  symlinkSync,
  linkSync,
  rmSync,
  utimesSync,
  statSync,
  renameSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { GeneratedStorageFilesystem } from '../../src/storage/filesystem';

const dirs: string[] = [];
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});
const fixture = () => {
  const path = mkdtempSync(join(realpathSync(tmpdir()), 'postbox-fs025-'));
  dirs.push(path);
  return path;
};
const poolId = 'a'.repeat(64);
const poolName = `pool-${poolId}`;
const anotherPoolName = `pool-${'b'.repeat(64)}`;
const owner = () => randomUUID();

async function prepared() {
  const parent = fixture();
  const rootPath = join(parent, 'owned-root');
  const workspace = join(parent, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'source.ts'), 'preserve');
  const fs = new GeneratedStorageFilesystem();
  const ownerNonce = owner();
  const poolNonce = owner();
  const made = await fs.ensure({ rootPath, ownerNonce, relativeName: poolName, poolNonce });
  return { parent, rootPath, workspace, fs, ownerNonce, poolNonce, made };
}

describe('025 owned filesystem boundary', () => {
  it('canonicalizes trusted workspace aliases and exposes replacement identity without adopting it', async () => {
    const parent = fixture();
    const path = join(parent, 'work');
    mkdirSync(path);
    const fs = new GeneratedStorageFilesystem();
    const first = await fs.workspace(path);
    const alias = join(parent, 'alias');
    symlinkSync(path, alias);
    const fromAlias = await fs.workspace(alias);
    const fromTraversal = await fs.workspace(`${path}/../work`);
    expect(fromAlias).toEqual(first);
    expect(fromTraversal).toEqual(first);
    expect(first.path).toBe(resolve(path));
    const poolKey = (x: typeof first) =>
      createHash('sha256')
        .update(JSON.stringify(['tenant', 'host', x.path, x.dev, x.ino, 'go-build-cache']))
        .digest('hex');
    expect(poolKey(fromAlias)).toBe(poolKey(first));
    renameSync(path, join(parent, 'old-work'));
    mkdirSync(path);
    const replacement = await fs.workspace(alias);
    expect(replacement.ino).not.toBe(first.ino);
    expect(poolKey(replacement)).not.toBe(poolKey(first));
    await expect(fs.workspace(join(parent, 'missing'))).rejects.toThrow();
  });

  it.each(['git-directory', 'git-file', 'thread-storage', 'ssh', 'git-component'] as const)(
    'refuses pool roots beneath protected %s before mkdir',
    async (kind) => {
      const parent = fixture();
      let ancestor: string;
      if (kind === 'git-directory' || kind === 'git-file') {
        ancestor = join(parent, 'foreign-repo');
        mkdirSync(ancestor);
        if (kind === 'git-directory') mkdirSync(join(ancestor, '.git'));
        else writeFileSync(join(ancestor, '.git'), 'gitdir: /private/synthetic-worktree');
      } else {
        ancestor = join(
          parent,
          kind === 'ssh' ? '.ssh' : kind === 'git-component' ? '.git' : 'thread-storage',
        );
        mkdirSync(ancestor);
      }
      const nested = join(ancestor, 'nested');
      mkdirSync(nested);
      const sentinel = join(nested, 'protected');
      writeFileSync(sentinel, 'do not modify');
      const fs = new GeneratedStorageFilesystem();
      await expect(
        fs.ensure({
          rootPath: join(nested, 'new-root'),
          ownerNonce: owner(),
          relativeName: poolName,
          poolNonce: owner(),
        }),
      ).rejects.toThrow();
      expect(readdirSync(nested)).toEqual(['protected']);
      expect(readFileSync(sentinel, 'utf8')).toBe('do not modify');
    },
  );

  it('refuses a previously owned root if a protected Git ancestor appears', async () => {
    const { fs, parent, rootPath, ownerNonce, poolNonce, made } = await prepared();
    mkdirSync(join(parent, '.git'));
    await expect(
      fs.ensure({
        rootPath,
        ownerNonce,
        relativeName: poolName,
        poolNonce,
        expectedRoot: made.root,
        expectedPool: made.pool,
      }),
    ).rejects.toThrow();
    await expect(
      fs.scan({
        rootPath,
        ownerNonce,
        rootIdentity: made.root,
        targets: [
          { id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool },
        ],
        knownPoolNames: [poolName],
      }),
    ).rejects.toThrow();
    expect(readdirSync(made.path)).toContain('.postbox-pool');
    const other = await prepared();
    writeFileSync(join(other.rootPath, '.git'), 'gitdir: /private/synthetic');
    await expect(
      other.fs.ensure({
        rootPath: other.rootPath,
        ownerNonce: other.ownerNonce,
        relativeName: anotherPoolName,
        poolNonce: owner(),
        expectedRoot: other.made.root,
      }),
    ).rejects.toThrow();
    expect(readdirSync(other.rootPath)).not.toContain(anotherPoolName);
  });

  it('creates only fresh nonce-owned root and pool, and recovers exactly the same identities', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made, workspace } = await prepared();
    expect(readFileSync(join(workspace, 'source.ts'), 'utf8')).toBe('preserve');
    const reused = await fs.ensure({
      rootPath,
      ownerNonce,
      relativeName: poolName,
      poolNonce,
      expectedRoot: made.root,
      expectedPool: made.pool,
    });
    expect(reused).toEqual(made);
    await expect(
      fs.ensure({ rootPath, ownerNonce: owner(), relativeName: poolName, poolNonce }),
    ).rejects.toThrow();
    await expect(
      fs.ensure({ rootPath, ownerNonce, relativeName: poolName, poolNonce: owner() }),
    ).rejects.toThrow();
    await expect(
      fs.ensure({
        rootPath,
        ownerNonce,
        relativeName: poolName,
        poolNonce,
        expectedPool: { ...made.pool, ino: '0' },
      }),
    ).rejects.toThrow();
    expect(readFileSync(join(workspace, 'source.ts'), 'utf8')).toBe('preserve');
  });

  it('refuses existing unowned root, foreign pool, unsafe name, symlink root and ancestor', async () => {
    const parent = fixture();
    const fs = new GeneratedStorageFilesystem();
    const rootPath = join(parent, 'unknown');
    mkdirSync(rootPath);
    writeFileSync(join(rootPath, 'sentinel'), 'keep');
    const args = { ownerNonce: owner(), relativeName: poolName, poolNonce: owner() };
    await expect(fs.ensure({ rootPath, ...args })).rejects.toThrow();
    expect(readFileSync(join(rootPath, 'sentinel'), 'utf8')).toBe('keep');
    symlinkSync(rootPath, join(parent, 'root-link'));
    await expect(fs.ensure({ rootPath: join(parent, 'root-link'), ...args })).rejects.toThrow();
    symlinkSync(parent, join(parent, 'ancestor-link'));
    await expect(
      fs.ensure({ rootPath: join(parent, 'ancestor-link', 'new-root'), ...args }),
    ).rejects.toThrow();
    await expect(
      fs.ensure({ rootPath: join(parent, 'good-root'), ...args, relativeName: '../escape' }),
    ).rejects.toThrow();
    const owned = await prepared();
    mkdirSync(join(owned.rootPath, anotherPoolName));
    await expect(
      owned.fs.ensure({
        rootPath: owned.rootPath,
        ownerNonce: owned.ownerNonce,
        relativeName: anotherPoolName,
        poolNonce: owner(),
      }),
    ).rejects.toThrow();
  });

  it('serializes concurrent creates and never adopts a mismatched pool', async () => {
    const { fs, rootPath, ownerNonce } = await prepared();
    const poolNonce = owner();
    const input = { rootPath, ownerNonce, relativeName: anotherPoolName, poolNonce };
    const [one, two] = await Promise.all([fs.ensure(input), fs.ensure(input)]);
    expect(one).toEqual(two);
    await expect(fs.ensure({ ...input, poolNonce: owner() })).rejects.toThrow();
  });

  it('reports logical size and available bytes without changing file contents or mtimes', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made } = await prepared();
    writeFileSync(join(made.path, 'one'), 'hello');
    mkdirSync(join(made.path, 'sub'));
    writeFileSync(join(made.path, 'sub', 'two'), 'abc');
    const before = lstatSync(join(made.path, 'one')).mtimeMs;
    const result = await fs.scan({
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName],
    });
    expect(Date.parse(result.startedAt)).toBeLessThanOrEqual(Date.parse(result.finishedAt));
    expect(result.availableBytes === null || result.availableBytes >= 0).toBe(true);
    expect(result.pools).toHaveLength(1);
    if (process.platform === 'darwin') expect(result.pools[0]).toMatchObject({ complete: true });
    if (result.pools[0]!.complete)
      expect(result.pools[0]).toMatchObject({ logicalBytes: 8, files: 2 });
    else expect(result.pools[0]!.logicalBytes).toBeNull();
    expect(readFileSync(join(made.path, 'one'), 'utf8')).toBe('hello');
    expect(lstatSync(join(made.path, 'one')).mtimeMs).toBe(before);
  });

  it('observes unchanged access timestamps on this temporary filesystem', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made } = await prepared();
    const proof = join(rootPath, '.postbox-owner');
    const time = new Date('2001-01-01T00:00:00.000Z');
    for (const path of [rootPath, made.path, proof]) utimesSync(path, time, time);
    const paths = [rootPath, made.path, proof];
    const before = paths.map((path) => statSync(path).atimeMs);
    await fs.scan({
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName],
    });
    expect(paths.map((path) => statSync(path).atimeMs)).toEqual(before);
  });

  it.each(['symlink', 'hardlink', 'foreign'])(
    'refuses complete accounting when %s is encountered',
    async (kind) => {
      const { fs, rootPath, ownerNonce, poolNonce, made, workspace } = await prepared();
      if (kind === 'symlink') symlinkSync(join(workspace, 'source.ts'), join(made.path, 'link'));
      if (kind === 'hardlink') linkSync(join(workspace, 'source.ts'), join(made.path, 'hard'));
      if (kind === 'foreign') writeFileSync(join(rootPath, 'foreign'), 'retain');
      const result = await fs.scan({
        rootPath,
        ownerNonce,
        rootIdentity: made.root,
        targets: [
          { id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool },
        ],
        knownPoolNames: [poolName],
      });
      expect(result.pools[0]).toMatchObject({ complete: false, logicalBytes: null });
      expect(readFileSync(join(workspace, 'source.ts'), 'utf8')).toBe('preserve');
    },
  );

  it('rejects a special file without reading it or changing adjacent evidence', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made, workspace } = await prepared();
    const fifo = join(made.path, 'fifo');
    const madeFifo = spawnSync('/usr/bin/python3', [
      '-I',
      '-S',
      '-c',
      'import os, sys; os.mkfifo(sys.argv[1], 0o600)',
      fifo,
    ]);
    expect(madeFifo.status).toBe(0);
    const result = await fs.scan({
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName],
    });
    expect(result.pools[0]).toMatchObject({ complete: false, logicalBytes: null });
    expect(readFileSync(join(workspace, 'source.ts'), 'utf8')).toBe('preserve');
  });

  it('does not create a missing object when an expected identity was supplied', async () => {
    const parent = fixture();
    const fs = new GeneratedStorageFilesystem();
    const rootPath = join(parent, 'missing');
    const fake = { dev: '1', ino: '2', uid: process.getuid!() };
    await expect(
      fs.ensure({
        rootPath,
        ownerNonce: owner(),
        relativeName: poolName,
        poolNonce: owner(),
        expectedRoot: fake,
      }),
    ).rejects.toThrow();
    expect(readdirSync(parent)).toEqual([]);
    const owned = await prepared();
    await expect(
      fs.ensure({
        rootPath: owned.rootPath,
        ownerNonce: owned.ownerNonce,
        relativeName: anotherPoolName,
        poolNonce: owner(),
        expectedPool: fake,
      }),
    ).rejects.toThrow();
    expect(readdirSync(owned.rootPath)).not.toContain(anotherPoolName);
  });

  it('marks changing directories and depth overflow incomplete without touching source', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made, workspace } = await prepared();
    const folder = join(made.path, 'sub');
    mkdirSync(folder);
    writeFileSync(join(folder, 'nested'), 'cache');
    const request = {
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName],
    };
    const bounded = await new GeneratedStorageFilesystem({ maxDepth: 0 }).scan(request);
    expect(bounded.pools[0]).toMatchObject({ complete: false, logicalBytes: null });
    for (let i = 0; i < 500; i++) writeFileSync(join(made.path, `file-${i}`), 'x');
    let n = 0;
    const timer = setInterval(() => writeFileSync(join(made.path, `writing-${n++}`), 'x'), 1);
    try {
      const active = await fs.scan(request);
      expect(active.pools[0]).toMatchObject({ complete: false, logicalBytes: null });
    } finally {
      clearInterval(timer);
    }
    expect(readFileSync(join(workspace, 'source.ts'), 'utf8')).toBe('preserve');
  });

  it('refuses a replaced or forged ownership proof and does not change it', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made } = await prepared();
    const marker = join(made.path, '.postbox-pool');
    writeFileSync(marker, owner());
    await expect(
      fs.ensure({
        rootPath,
        ownerNonce,
        relativeName: poolName,
        poolNonce,
        expectedRoot: made.root,
        expectedPool: made.pool,
      }),
    ).rejects.toThrow();
    const scan = await fs.scan({
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName],
    });
    expect(scan.pools[0]).toMatchObject({ complete: false, logicalBytes: null });
    expect(readFileSync(marker, 'utf8')).not.toBe(poolNonce);
  });

  it('bounds scans, refuses replaced identity and does not disclose known other pools', async () => {
    const { rootPath, ownerNonce, poolNonce, made } = await prepared();
    const limited = new GeneratedStorageFilesystem({ maxEntries: 1 });
    writeFileSync(join(made.path, 'one'), 'one');
    writeFileSync(join(made.path, 'two'), 'two');
    const request = {
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName, anotherPoolName],
    };
    const result = await limited.scan(request);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]).toMatchObject({ complete: false, logicalBytes: null });
    expect(JSON.stringify(result)).not.toContain(anotherPoolName);
    await expect(
      limited.scan({ ...request, rootIdentity: { ...made.root, ino: '0' } }),
    ).rejects.toThrow();
    expect(readdirSync(made.path)).toContain('one');
  });
});

describe('025 helper lifecycle', () => {
  it('bounds repeated kill attempts and still waits for close if the helper is unresponsive', async () => {
    vi.resetModules();
    vi.useFakeTimers();
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn(() => false);
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:child_process')>()),
      spawn: () => child,
    }));
    const { GeneratedStorageFilesystem: MockedFilesystem } =
      await import('../../src/storage/filesystem');
    const operation = new MockedFilesystem({ timeoutMs: 10 }).workspace('/private/tmp/synthetic');
    let settled = false;
    void operation.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(child.kill).toHaveBeenCalledTimes(4);
      expect(settled).toBe(false);
    } finally {
      child.emit('close', null, 'SIGKILL');
      await expect(operation).rejects.toThrow(/timed out/);
      vi.doUnmock('node:child_process');
      vi.resetModules();
      vi.useRealTimers();
    }
  });
  it.each(['timeout', 'stdout', 'stderr'] as const)(
    'waits for owned helper close before rejecting after %s failure',
    async (mode) => {
      vi.resetModules();
      let signalKill!: () => void;
      const killed = new Promise<void>((resolve) => {
        signalKill = resolve;
      });
      const child = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn(() => {
        signalKill();
        return true;
      });
      vi.doMock('node:child_process', async (importOriginal) => ({
        ...(await importOriginal<typeof import('node:child_process')>()),
        spawn: () => child,
      }));
      const { GeneratedStorageFilesystem: MockedFilesystem } =
        await import('../../src/storage/filesystem');
      const operation = new MockedFilesystem({ timeoutMs: 25 }).workspace('/private/tmp/synthetic');
      let settled = false;
      void operation.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      if (mode === 'stdout') child.stdout.emit('data', Buffer.alloc(128 * 1024 + 1));
      if (mode === 'stderr') child.stderr.emit('data', Buffer.alloc(128 * 1024 + 1));
      await killed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        expect(settled).toBe(false);
        child.emit('error', new Error('synthetic kill delivery error'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
      } finally {
        child.emit('close', null, 'SIGKILL');
        await expect(operation).rejects.toThrow(mode === 'timeout' ? /timed out/ : /output limit/);
        vi.doUnmock('node:child_process');
        vi.resetModules();
      }
    },
  );
});

describe('025 correction: observational inspect and protected roots', () => {
  const asInspector = (fs: GeneratedStorageFilesystem) => fs;
  it('observes an absent root without mkdir, markers, locks, or mtime changes, then sees late owned creation', async () => {
    const parent = fixture();
    const rootPath = join(parent, 'pending');
    const fs = new GeneratedStorageFilesystem();
    const nonce = owner();
    const poolNonce = owner();
    const request = { rootPath, ownerNonce: nonce, relativeName: poolName, poolNonce };
    const before = readdirSync(parent);
    const mtime = statSync(parent).mtimeMs;
    const absent = await asInspector(fs).inspect(request);
    expect(absent).toMatchObject({
      state: 'absent',
      missing: 'root',
      parent: { path: parent },
      path: join(rootPath, poolName),
    });
    expect(readdirSync(parent)).toEqual(before);
    expect(statSync(parent).mtimeMs).toBe(mtime);
    const created = await fs.ensure(request);
    expect(await asInspector(fs).inspect(request)).toEqual({ state: 'present', ...created });
  });
  it('observes an absent pool without touching the existing root, then verifies late creation', async () => {
    const { fs, rootPath, ownerNonce, made } = await prepared();
    const poolNonce = owner();
    const request = {
      rootPath,
      ownerNonce,
      relativeName: anotherPoolName,
      poolNonce,
      expectedRoot: made.root,
    };
    const names = readdirSync(rootPath).sort();
    const before = statSync(rootPath).mtimeMs;
    const absent = await asInspector(fs).inspect(request);
    expect(absent).toMatchObject({
      state: 'absent',
      missing: 'pool',
      parent: made.root,
      root: made.root,
      path: join(rootPath, anotherPoolName),
    });
    expect(readdirSync(rootPath).sort()).toEqual(names);
    expect(statSync(rootPath).mtimeMs).toBe(before);
    const created = await fs.ensure(request);
    expect(await asInspector(fs).inspect(request)).toEqual({ state: 'present', ...created });
  });
  it('does not acquire the creation lock while observing an owned pool', async () => {
    const { fs, rootPath, ownerNonce, poolNonce, made } = await prepared();
    const script =
      "import fcntl,sys; f=open(sys.argv[1],'r+'); fcntl.flock(f,fcntl.LOCK_EX); print('held',flush=True); sys.stdin.read()";
    const holder = spawn(
      '/usr/bin/python3',
      ['-I', '-S', '-c', script, join(rootPath, '.postbox-lock')],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once('data', () => resolve());
        holder.once('error', reject);
        holder.once('close', (code) => reject(new Error(`lock fixture exited early: ${code}`)));
      });
      const operation = asInspector(fs).inspect({
        rootPath,
        ownerNonce,
        relativeName: poolName,
        poolNonce,
        expectedRoot: made.root,
        expectedPool: made.pool,
      });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('inspect blocked on creation lock')), 2000);
      });
      expect(await Promise.race([operation, deadline])).toEqual({ state: 'present', ...made });
    } finally {
      if (timer) clearTimeout(timer);
      const done = new Promise<void>((resolve) => {
        if (holder.exitCode !== null) resolve();
        else holder.once('close', () => resolve());
      });
      holder.stdin.end();
      await done;
    }
  });

  it('rejects a missing ancestor, an incomplete marker and vanished committed root/pool as unknown', async () => {
    const parent = fixture();
    const fs = new GeneratedStorageFilesystem();
    const request = {
      rootPath: join(parent, 'missing-ancestor', 'root'),
      ownerNonce: owner(),
      relativeName: poolName,
      poolNonce: owner(),
    };
    await expect(asInspector(fs).inspect(request)).rejects.toThrow();
    expect(readdirSync(parent)).toEqual([]);
    const partial = join(parent, 'partial');
    mkdirSync(partial);
    await expect(asInspector(fs).inspect({ ...request, rootPath: partial })).rejects.toThrow();
    expect(readdirSync(partial)).toEqual([]);
    const current = await prepared();
    const newName = anotherPoolName;
    mkdirSync(join(current.rootPath, newName));
    await expect(
      asInspector(current.fs).inspect({
        rootPath: current.rootPath,
        ownerNonce: current.ownerNonce,
        relativeName: newName,
        poolNonce: owner(),
      }),
    ).rejects.toThrow();
    renameSync(current.made.path, join(current.rootPath, 'moved-pool'));
    await expect(
      asInspector(current.fs).inspect({
        rootPath: current.rootPath,
        ownerNonce: current.ownerNonce,
        relativeName: poolName,
        poolNonce: current.poolNonce,
        expectedRoot: current.made.root,
        expectedPool: current.made.pool,
      }),
    ).rejects.toThrow();
    renameSync(current.rootPath, join(current.parent, 'moved-root'));
    await expect(
      asInspector(current.fs).inspect({
        rootPath: current.rootPath,
        ownerNonce: current.ownerNonce,
        relativeName: poolName,
        poolNonce: current.poolNonce,
        expectedRoot: current.made.root,
      }),
    ).rejects.toThrow();
  });
  it.each([
    'equal',
    'root-under-protected',
    'protected-under-root',
    'symlink-alias',
    'relative-alias',
  ] as const)('rejects protected root overlap (%s) before mkdir or observation', async (mode) => {
    const parent = fixture();
    const fs = new GeneratedStorageFilesystem();
    const data = join(parent, 'protected');
    mkdirSync(data);
    writeFileSync(join(data, 'sentinel'), 'keep');
    let rootPath = join(data, 'new-root');
    let protectedRoot = data;
    if (mode === 'equal') rootPath = data;
    if (mode === 'protected-under-root') {
      rootPath = join(parent, 'new-root');
      protectedRoot = join(rootPath, 'future-data');
    }
    if (mode === 'symlink-alias' || mode === 'relative-alias') {
      const alias = join(parent, 'alias');
      symlinkSync(data, alias);
      protectedRoot = mode === 'relative-alias' ? relative(process.cwd(), alias) : alias;
    }
    const request = {
      rootPath,
      ownerNonce: owner(),
      relativeName: poolName,
      poolNonce: owner(),
      protectedRoots: [protectedRoot],
    };
    await expect(fs.ensure(request)).rejects.toThrow();
    await expect(asInspector(fs).inspect(request)).rejects.toThrow();
    expect(readFileSync(join(data, 'sentinel'), 'utf8')).toBe('keep');
    expect(readdirSync(data)).toEqual(['sentinel']);
    if (mode === 'protected-under-root') expect(readdirSync(parent)).not.toContain('new-root');
  });
  it('recognizes a non-existent protected descendant reached through a symlink alias', async () => {
    const parent = fixture();
    const data = join(parent, 'data');
    mkdirSync(data);
    const alias = join(parent, 'alias');
    symlinkSync(data, alias);
    const fs = new GeneratedStorageFilesystem();
    const request = {
      rootPath: join(data, 'future', 'cache'),
      ownerNonce: owner(),
      relativeName: poolName,
      poolNonce: owner(),
      protectedRoots: [join(alias, 'future')],
    };
    await expect(fs.ensure(request)).rejects.toThrow(/PROTECTED_ROOT_OVERLAP/);
    expect(readdirSync(data)).toEqual([]);
  });

  it.runIf(process.platform === 'darwin')(
    'recognizes an actual macOS volume alias by ancestor identity when available',
    async ({ skip }) => {
      const parent = fixture();
      const volumeAlias = `/System/Volumes/Data${parent}`;
      let aliasIdentity: ReturnType<typeof statSync>;
      try {
        aliasIdentity = statSync(volumeAlias);
      } catch {
        skip();
        return;
      }
      const realIdentity = statSync(parent);
      if (aliasIdentity.dev !== realIdentity.dev || aliasIdentity.ino !== realIdentity.ino) {
        skip();
        return;
      }
      const fs = new GeneratedStorageFilesystem();
      const request = {
        rootPath: join(parent, 'new-root'),
        ownerNonce: owner(),
        relativeName: poolName,
        poolNonce: owner(),
        protectedRoots: [volumeAlias],
      };
      await expect(fs.ensure(request)).rejects.toThrow(/PROTECTED_ROOT_OVERLAP/);
      expect(readdirSync(parent)).toEqual([]);
    },
  );

  it('blocks existing-root inspect and accounting against an added protected alias without mutation', async () => {
    const { fs, parent, rootPath, ownerNonce, poolNonce, made } = await prepared();
    const alias = join(parent, 'alias');
    symlinkSync(rootPath, alias);
    const request = {
      rootPath,
      ownerNonce,
      relativeName: poolName,
      poolNonce,
      expectedRoot: made.root,
      expectedPool: made.pool,
      protectedRoots: [alias],
    };
    const before = readdirSync(rootPath).sort();
    await expect(asInspector(fs).inspect(request)).rejects.toThrow();
    await expect(fs.ensure(request)).rejects.toThrow();
    const scan = {
      rootPath,
      ownerNonce,
      rootIdentity: made.root,
      targets: [{ id: poolId, relativeName: poolName, ownerNonce: poolNonce, identity: made.pool }],
      knownPoolNames: [poolName],
      protectedRoots: [alias],
    };
    await expect(fs.scan(scan)).rejects.toThrow();
    expect(readdirSync(rootPath).sort()).toEqual(before);
  });
});
