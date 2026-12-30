import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnCalls = vi.hoisted(
  () => [] as Array<{ command: string; args: string[]; cwd: string | undefined }>,
);

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: unknown) => {
      spawnCalls.push({
        command: String(command),
        args: Array.isArray(args) ? args.map(String) : [],
        cwd:
          typeof options === 'object' && options !== null && 'cwd' in options
            ? String((options as { cwd?: unknown }).cwd)
            : undefined,
      });
      return (actual.spawn as (...params: unknown[]) => unknown)(command, args, options);
    }),
  };
});

import {
  SOURCE_BUNDLE_MAX_RAW_BYTES,
  computeSourceBundleDigest,
  computeSourceTreeManifestDigest,
  type VerificationSourceBundleEntry,
} from '../../src/adapters/candidate-preservation';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import { deriveEffectiveVerificationPolicy } from '../../src/domain/placement-rules';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { MemoryStore } from '../../src/store/memory';
import { tenant } from '../helpers/shared-026';
import { coordinationHarness } from '../helpers/shared-026.coordination';

const VBUNDLE_MAX_FILE_BYTES = 8 * 1024 * 1024;

type TreeMaterializer = {
  materializeFullTreeFromGitTree(
    cwd: string,
    treeSha: string,
    env: Record<string, string>,
    deletions: readonly string[],
  ): Promise<{
    sortedFiles: VerificationSourceBundleEntry[];
    sortedDeletions: string[];
  }>;
};

function gitSync(cwd: string, args: string[], input?: Buffer): Buffer {
  return execFileSync('git', args, {
    cwd,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initGitRepo(repoDir: string): void {
  gitSync(repoDir, ['init', '-b', 'main']);
}

function hashBlobSync(repoDir: string, content: Buffer): string {
  return gitSync(repoDir, ['hash-object', '-w', '--stdin'], content).toString('utf8').trim();
}

function makeFlatTreeSync(
  repoDir: string,
  entries: ReadonlyArray<{ mode: string; type: 'blob' | 'commit'; oid: string; name: string }>,
): string {
  const payload = Buffer.concat(
    entries.map((entry) =>
      Buffer.from(`${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}\0`, 'utf8'),
    ),
  );
  return gitSync(repoDir, ['mktree', '-z'], payload).toString('utf8').trim();
}

function createService(repoPath?: string): PoolInvitesService {
  const store = new MemoryStore();
  const clock = new FakeClock(new Date('2026-06-01T12:00:00.000Z'));
  return new PoolInvitesService({
    coordinatorUrl: 'http://127.0.0.1:4100',
    binaryBaseUrl: 'https://artifacts.example/releases',
    clock,
    store,
    shared: {
      collaborationId: 'batch-tree-unit',
      keyId: 'key-1',
      replayKey: Buffer.alloc(32, 0x72),
      credentials: [],
      verifyRepository: async (identity) => identity,
    },
    ...(repoPath ? { verificationBundleRepoPath: () => repoPath } : {}),
    verifyGitHubIdentity: async () => null,
  });
}

function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-c') {
      i += 1;
      continue;
    }
    return args[i] ?? '';
  }
  return '';
}

async function expectPostboxError(
  promise: Promise<unknown>,
  expectedCode: PostboxError['code'],
  expectedMessage: string | RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PostboxError);
  const postboxErr = caught as PostboxError;
  expect(postboxErr.code).toBe(expectedCode);
  if (typeof expectedMessage === 'string') {
    expect(postboxErr.message).toBe(expectedMessage);
  } else {
    expect(postboxErr.message).toMatch(expectedMessage);
  }
}

describe('PoolInvitesService batched git cat-file --batch tree materializer', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    spawnCalls.length = 0;
    for (const dir of tempDirs.splice(0).reverse()) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const raw = await mkdtemp(join(tmpdir(), prefix));
    const canonical = await realpath(raw);
    tempDirs.push(canonical);
    return canonical;
  }

  it('materializes a 215-file repository tree (nested dirs, executable 100755, UTF-8, empty & duplicate blobs) in at most 2 git spawns', async () => {
    const root = await makeTempDir('postbox-batch-tree-215-');
    const repoDir = join(root, 'repo');
    await mkdir(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const expectedEntries = new Map<string, { content: Buffer; mode: 'file' | 'executable' }>();

    // 180 nested TypeScript source files (with periodic duplicate blob contents)
    for (let i = 0; i < 180; i += 1) {
      const group = String(Math.floor(i / 15)).padStart(2, '0');
      const sub = String(i % 5).padStart(2, '0');
      const relPath = `src/pkg-${group}/sub-${sub}/module-${String(i).padStart(3, '0')}.ts`;
      const body =
        i % 25 === 0
          ? 'export const SHARED_CONST = "duplicate-blob-content";\n'
          : `export const value_${i} = ${i * 17};\nexport function fn_${i}(): number {\n  return value_${i};\n}\n`;
      const buf = Buffer.from(body, 'utf8');
      const absPath = join(repoDir, relPath);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, buf);
      expectedEntries.set(relPath, { content: buf, mode: 'file' });
    }

    // 25 executable 100755 shell scripts across nested directories
    for (let i = 0; i < 25; i += 1) {
      const relPath = `scripts/stage-${i % 3}/tool-${String(i).padStart(2, '0')}.sh`;
      const buf = Buffer.from(
        `#!/usr/bin/env bash\nset -euo pipefail\necho "script-${i}"\n`,
        'utf8',
      );
      const absPath = join(repoDir, relPath);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, buf);
      await chmod(absPath, 0o755);
      expectedEntries.set(relPath, { content: buf, mode: 'executable' });
    }

    // Base commit with first 205 files so QA integration commit advances baseSha with 10 delta files
    gitSync(repoDir, ['add', '.']);
    gitSync(repoDir, ['commit', '-m', 'base 205 files']);
    const baseSha = gitSync(repoDir, ['rev-parse', 'HEAD']).toString('utf8').trim();

    // 10 special/edge-case source files (empty 0-byte, no trailing newline, multi-byte UTF-8, approved basenames)
    const specials: Array<{ path: string; content: Buffer; executable?: boolean }> = [
      { path: 'Dockerfile', content: Buffer.from('FROM node:20-alpine\nWORKDIR /app\n', 'utf8') },
      { path: 'Makefile', content: Buffer.from('all:\n\t@echo ok\n', 'utf8') },
      { path: '.gitignore', content: Buffer.from('node_modules/\ndist/\n', 'utf8') },
      {
        path: 'README.md',
        content: Buffer.from('# Batch Tree Test — Café & Naïve UTF-8 ✓\n', 'utf8'),
      },
      { path: 'src/empty.ts', content: Buffer.alloc(0) },
      {
        path: 'src/no-trailing-newline.ts',
        content: Buffer.from('export const tail = 42;', 'utf8'),
      },
      { path: 'src/single-newline.txt', content: Buffer.from('\n', 'utf8') },
      {
        path: 'docs/unicode-café.md',
        content: Buffer.from('λ → ∀x ∈ ℝ: x² ≥ 0\n日本語テスト\n', 'utf8'),
      },
      {
        path: 'scripts/bootstrap.py',
        content: Buffer.from('#!/usr/bin/env python3\nprint("ready")', 'utf8'),
        executable: true,
      },
      {
        path: 'config/settings.json',
        content: Buffer.from('{"batch":true,"files":215}\n', 'utf8'),
      },
    ];

    for (const item of specials) {
      const absPath = join(repoDir, item.path);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, item.content);
      if (item.executable) {
        await chmod(absPath, 0o755);
      }
      expectedEntries.set(item.path, {
        content: item.content,
        mode: item.executable ? 'executable' : 'file',
      });
    }

    expect(expectedEntries.size).toBe(215);

    gitSync(repoDir, ['add', '.']);
    gitSync(repoDir, ['commit', '-m', 'advance to 215 files']);
    const commitSha = gitSync(repoDir, ['rev-parse', 'HEAD']).toString('utf8').trim();
    const treeSha = gitSync(repoDir, ['rev-parse', `${commitSha}^{tree}`])
      .toString('utf8')
      .trim();

    const service = createService(repoDir);
    const materializer = service as unknown as TreeMaterializer;

    spawnCalls.length = 0;
    const result = await materializer.materializeFullTreeFromGitTree(repoDir, treeSha, {}, [
      'obsolete/deleted-file.ts',
    ]);
    const gitSpawns = spawnCalls.filter((call) => call.command === 'git');

    // Must spawn at most 2 git processes: `ls-tree` + `cat-file --batch` (instead of 216!)
    expect(gitSpawns.length).toBeLessThanOrEqual(2);
    expect(gitSpawns.length).toBe(2);
    expect(gitSubcommand(gitSpawns[0]!.args)).toBe('ls-tree');
    expect(gitSubcommand(gitSpawns[1]!.args)).toBe('cat-file');
    expect(gitSpawns[1]!.args).toContain('--batch');
    expect(gitSpawns.some((call) => call.args.includes('blob'))).toBe(false);

    expect(result.sortedDeletions).toEqual(['obsolete/deleted-file.ts']);
    expect(result.sortedFiles).toHaveLength(215);

    const expectedSortedPaths = [...expectedEntries.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    expect(result.sortedFiles.map((f) => f.path)).toEqual(expectedSortedPaths);

    for (const file of result.sortedFiles) {
      const expected = expectedEntries.get(file.path)!;
      expect(file.mode).toBe(expected.mode);
      expect(Buffer.from(file.bytes, 'base64').equals(expected.content)).toBe(true);
    }

    // Also verify end-to-end public QA coordinator bundle materialization against bare clone
    const bareRepo = join(root, 'coord.git');
    gitSync(root, ['clone', '--bare', repoDir, bareRepo]);
    const h = await coordinationHarness('memory', false);
    try {
      const bundleDir = join(root, 'bundles');
      const coordService = new PoolInvitesService({
        coordinatorUrl: h.baseUrl,
        binaryBaseUrl: h.baseUrl,
        clock: h.clock,
        store: h.store,
        bus: h.services.bus,
        wakeup: h.services.wakeup,
        shared: h.shared,
        verificationBundleDirectory: bundleDir,
        verificationBundleRepoPath: () => bareRepo,
        verifyGitHubIdentity: async () => null,
      });
      await mkdir(bundleDir, { mode: 0o700 });
      const policy = deriveEffectiveVerificationPolicy(
        { policyVersion: '1.0.0', checks: {}, rules: [] },
        { issueLabels: [] },
      );
      h.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: h.runId,
        baseBranch: 'main',
        baseSha,
        integrationBranch: `postbox/run-${h.runId}`,
        integrationSha: commitSha,
        updatedAt: h.clock.now().toISOString(),
      });
      const meta = h.store.getSharedRun(tenant, h.runId)!;
      meta.effectiveVerificationPolicy = policy;
      meta.qaStage = 'required';
      meta.qaState = 'in_qa';
      meta.qaAttempt = 0;
      meta.reviewedIntegrationSha = commitSha;
      meta.reviewedIntegrationTreeSha = treeSha;
      h.store.putSharedRun(meta);

      spawnCalls.length = 0;
      const qaBundle = await coordService.materializeVerificationBundleFromCoordinatorGit({
        scopeId: 'scope',
        runId: h.runId,
        stage: 'qa',
        target: {
          kind: 'integrated_qa',
          scopeId: 'scope',
          runId: h.runId,
          qaAttempt: 0,
          integratedCommitSha: commitSha,
          integratedTreeSha: treeSha,
        },
      });
      const batchSpawns = spawnCalls.filter(
        (call) =>
          call.command === 'git' &&
          gitSubcommand(call.args) === 'cat-file' &&
          call.args.includes('--batch'),
      );
      expect(batchSpawns).toHaveLength(1);

      const expectedFilesNoDel = result.sortedFiles;
      expect(qaBundle.sourceTreeManifestDigest).toBe(
        computeSourceTreeManifestDigest(expectedFilesNoDel, []),
      );
      expect(qaBundle.bundleDigest).toBe(
        computeSourceBundleDigest({
          baseSha,
          commitSha,
          treeSha,
          sourceDigest: qaBundle.sourceDigest,
          files: expectedFilesNoDel,
          deletions: [],
        }),
      );
      const storedRecord = h.store
        .getSharedRun(tenant, h.runId)!
        .coordination!.verificationBundles!.find((b) => b.transferKey === qaBundle.transferKey);
      expect(storedRecord).toBeDefined();
      const storedEnvelope = JSON.parse(
        await readFile(join(bundleDir, `${qaBundle.transferKey}.json`), 'utf8'),
      ) as {
        files: VerificationSourceBundleEntry[];
      };
      expect(storedEnvelope.files).toEqual(expectedFilesNoDel);
    } finally {
      await h.close();
    }
  });

  it('spawns 0 cat-file processes when the Git tree is empty', async () => {
    const repoDir = await makeTempDir('postbox-batch-tree-empty-');
    initGitRepo(repoDir);
    gitSync(repoDir, ['commit', '--allow-empty', '-m', 'empty']);
    const emptyTreeSha = gitSync(repoDir, ['rev-parse', 'HEAD^{tree}']).toString('utf8').trim();

    const materializer = createService() as unknown as TreeMaterializer;
    spawnCalls.length = 0;
    const result = await materializer.materializeFullTreeFromGitTree(repoDir, emptyTreeSha, {}, [
      'deleted/only.ts',
    ]);

    expect(result.sortedFiles).toEqual([]);
    expect(result.sortedDeletions).toEqual(['deleted/only.ts']);

    const gitSpawns = spawnCalls.filter((call) => call.command === 'git');
    expect(gitSpawns).toHaveLength(1);
    expect(gitSubcommand(gitSpawns[0]!.args)).toBe('ls-tree');
    const catFileSpawns = gitSpawns.filter((call) => gitSubcommand(call.args) === 'cat-file');
    expect(catFileSpawns).toHaveLength(0);
  });

  it('accepts exact per-file (8 MiB) and exact cumulative bundle (12 MiB) boundary sizes in 2 git spawns', async () => {
    const repoDir = await makeTempDir('postbox-batch-tree-exact-limits-');
    initGitRepo(repoDir);
    const materializer = createService() as unknown as TreeMaterializer;

    // 1. Single file at exact VBUNDLE_MAX_FILE_BYTES (8 MiB)
    const maxFileBuf = Buffer.alloc(VBUNDLE_MAX_FILE_BYTES, 0x61); // 'a'
    const exactFileOid = hashBlobSync(repoDir, maxFileBuf);
    const singleFileTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: exactFileOid, name: 'exact-8mib.txt' },
    ]);

    spawnCalls.length = 0;
    const singleRes = await materializer.materializeFullTreeFromGitTree(
      repoDir,
      singleFileTree,
      {},
      [],
    );
    expect(spawnCalls.filter((c) => c.command === 'git')).toHaveLength(2);
    expect(singleRes.sortedFiles).toHaveLength(1);
    expect(Buffer.from(singleRes.sortedFiles[0]!.bytes, 'base64').length).toBe(
      VBUNDLE_MAX_FILE_BYTES,
    );

    // 2. 1 x 8 MiB + 4 x 1 MiB = exact SOURCE_BUNDLE_MAX_RAW_BYTES (12 MiB)
    const oneMibOid = hashBlobSync(repoDir, Buffer.alloc(1024 * 1024, 0x61));
    const exactBundleEntries = [
      { mode: '100644', type: 'blob' as const, oid: exactFileOid, name: 'chunk-00.txt' },
      ...Array.from({ length: 4 }, (_, idx) => ({
        mode: '100644',
        type: 'blob' as const,
        oid: oneMibOid,
        name: `chunk-${String(idx + 1).padStart(2, '0')}.txt`,
      })),
    ];
    const exactBundleTree = makeFlatTreeSync(repoDir, exactBundleEntries);

    spawnCalls.length = 0;
    const bundleRes = await materializer.materializeFullTreeFromGitTree(
      repoDir,
      exactBundleTree,
      {},
      [],
    );
    expect(spawnCalls.filter((c) => c.command === 'git')).toHaveLength(2);
    expect(bundleRes.sortedFiles).toHaveLength(5);
    const totalBytes = bundleRes.sortedFiles.reduce(
      (sum, entry) => sum + Buffer.from(entry.bytes, 'base64').length,
      0,
    );
    expect(totalBytes).toBe(SOURCE_BUNDLE_MAX_RAW_BYTES);
  });

  it('rejects oversized single files (8 MiB + 1 and > 12 MiB) and oversized cumulative bundles (> 12 MiB) with exact BAD_REQUEST errors', async () => {
    const repoDir = await makeTempDir('postbox-batch-tree-oversize-');
    initGitRepo(repoDir);
    const materializer = createService() as unknown as TreeMaterializer;

    // 1. Single file = VBUNDLE_MAX_FILE_BYTES + 1
    const overMaxFileOid = hashBlobSync(repoDir, Buffer.alloc(VBUNDLE_MAX_FILE_BYTES + 1, 0x62));
    const overMaxFileTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: overMaxFileOid, name: 'over-8mib.txt' },
    ]);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, overMaxFileTree, {}, []),
      'BAD_REQUEST',
      'source-only bundle file exceeds per-file size limit',
    );
    expect(spawnCalls.filter((c) => c.command === 'git').length).toBeLessThanOrEqual(2);

    // 2. Single huge file > SOURCE_BUNDLE_MAX_RAW_BYTES (13 MiB) exceeding maxStdoutBytes stream cap
    const hugeBlobOid = hashBlobSync(
      repoDir,
      Buffer.alloc(SOURCE_BUNDLE_MAX_RAW_BYTES + 1024 * 1024, 0x63),
    );
    const hugeBlobTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: hugeBlobOid, name: 'huge-13mib.txt' },
    ]);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, hugeBlobTree, {}, []),
      'BAD_REQUEST',
      'source-only bundle file exceeds per-file size limit',
    );
    expect(spawnCalls.filter((c) => c.command === 'git').length).toBeLessThanOrEqual(2);

    // 3. Cumulative raw bytes = SOURCE_BUNDLE_MAX_RAW_BYTES + 1 (12 x 1 MiB + 1 byte)
    const oneMibOid = hashBlobSync(repoDir, Buffer.alloc(1024 * 1024, 0x64));
    const oneByteOid = hashBlobSync(repoDir, Buffer.from('x', 'utf8'));
    const overBundleByOneTree = makeFlatTreeSync(repoDir, [
      ...Array.from({ length: 12 }, (_, idx) => ({
        mode: '100644',
        type: 'blob' as const,
        oid: oneMibOid,
        name: `part-${String(idx).padStart(2, '0')}.txt`,
      })),
      { mode: '100644', type: 'blob', oid: oneByteOid, name: 'part-12.txt' },
    ]);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, overBundleByOneTree, {}, []),
      'BAD_REQUEST',
      'source-only bundle exceeds maximum raw byte limit',
    );
    expect(spawnCalls.filter((c) => c.command === 'git').length).toBeLessThanOrEqual(2);

    // 4. Cumulative raw bytes = 14 MiB (exceeding maxStdoutBytes stream cap across valid 1 MiB files)
    const overBundleStreamCapTree = makeFlatTreeSync(
      repoDir,
      Array.from({ length: 14 }, (_, idx) => ({
        mode: '100644',
        type: 'blob' as const,
        oid: oneMibOid,
        name: `part-${String(idx).padStart(2, '0')}.txt`,
      })),
    );
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, overBundleStreamCapTree, {}, []),
      'BAD_REQUEST',
      'source-only bundle exceeds maximum raw byte limit',
    );
    expect(spawnCalls.filter((c) => c.command === 'git').length).toBeLessThanOrEqual(2);
  });

  it('fails fast BEFORE spawning cat-file --batch on forbidden paths, symlinks, submodules, and file count overflow', async () => {
    const repoDir = await makeTempDir('postbox-batch-tree-failfast-');
    initGitRepo(repoDir);
    const materializer = createService() as unknown as TreeMaterializer;
    const okOid = hashBlobSync(repoDir, Buffer.from('export const ok = true;\n', 'utf8'));

    // 1. Disallowed path extension (.csv)
    const forbiddenPathTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: okOid, name: 'a.ts' },
      { mode: '100644', type: 'blob', oid: okOid, name: 'dump.csv' },
    ]);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, forbiddenPathTree, {}, []),
      'BAD_REQUEST',
      /source-only/i,
    );
    expect(
      spawnCalls.filter((c) => c.command === 'git' && gitSubcommand(c.args) === 'cat-file'),
    ).toHaveLength(0);

    // 2. Symlink mode (120000)
    const targetOid = hashBlobSync(repoDir, Buffer.from('a.ts', 'utf8'));
    const symlinkTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: okOid, name: 'a.ts' },
      { mode: '120000', type: 'blob', oid: targetOid, name: 'link.ts' },
    ]);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, symlinkTree, {}, []),
      'BAD_REQUEST',
      'source-only bundle forbids symlinks, submodules, and special Git modes',
    );
    expect(
      spawnCalls.filter((c) => c.command === 'git' && gitSubcommand(c.args) === 'cat-file'),
    ).toHaveLength(0);

    // 3. Submodule gitlink mode (160000 commit)
    gitSync(repoDir, ['commit', '--allow-empty', '-m', 'sub']);
    const subCommitSha = gitSync(repoDir, ['rev-parse', 'HEAD']).toString('utf8').trim();
    const submoduleTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: okOid, name: 'a.ts' },
      { mode: '160000', type: 'commit', oid: subCommitSha, name: 'vendor-sub' },
    ]);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, submoduleTree, {}, []),
      'BAD_REQUEST',
      'source-only bundle forbids symlinks, submodules, and special Git modes',
    );
    expect(
      spawnCalls.filter((c) => c.command === 'git' && gitSubcommand(c.args) === 'cat-file'),
    ).toHaveLength(0);

    // 4. File count + deletions > VBUNDLE_MAX_FILES (10,000)
    const twoFileTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: okOid, name: 'a.ts' },
      { mode: '100644', type: 'blob', oid: okOid, name: 'b.ts' },
    ]);
    const deletions9999 = Array.from({ length: 9_999 }, (_, idx) => `old/file-${idx}.ts`);
    spawnCalls.length = 0;
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, twoFileTree, {}, deletions9999),
      'BAD_REQUEST',
      'source-only bundle file count exceeds limit',
    );
    expect(
      spawnCalls.filter((c) => c.command === 'git' && gitSubcommand(c.args) === 'cat-file'),
    ).toHaveLength(0);
  });

  it('rejects binary NUL bytes, non-UTF-8 payloads, and embedded private keys in batched blob output', async () => {
    const repoDir = await makeTempDir('postbox-batch-tree-binary-');
    initGitRepo(repoDir);
    const materializer = createService() as unknown as TreeMaterializer;
    const goodOid = hashBlobSync(repoDir, Buffer.from('export const clean = 1;\n', 'utf8'));

    // 1. Embedded NUL byte surrounded by newlines (verifies strict Buffer offset framing)
    const nulBlobOid = hashBlobSync(repoDir, Buffer.from([0x61, 0x0a, 0x00, 0x0a, 0x62, 0x0a]));
    const nulTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: goodOid, name: '00-good.ts' },
      { mode: '100644', type: 'blob', oid: nulBlobOid, name: '01-nul.ts' },
      { mode: '100644', type: 'blob', oid: goodOid, name: '02-after.ts' },
    ]);
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, nulTree, {}, []),
      'BAD_REQUEST',
      /Binary NUL byte detected in source-only bundle entry: 01-nul\.ts/,
    );

    // 2. Invalid UTF-8 byte sequence without NUL bytes
    const invalidUtf8Oid = hashBlobSync(
      repoDir,
      Buffer.from([0x6f, 0x6b, 0x0a, 0xff, 0xfe, 0x80, 0x0a]),
    );
    const invalidUtf8Tree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: goodOid, name: '00-good.ts' },
      { mode: '100644', type: 'blob', oid: invalidUtf8Oid, name: '01-bad-utf8.txt' },
    ]);
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, invalidUtf8Tree, {}, []),
      'BAD_REQUEST',
      /Non-UTF-8 binary payload detected in source-only bundle entry: 01-bad-utf8\.txt/,
    );

    // 3. Embedded PEM private key marker
    const pemHeader = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
    const secretOid = hashBlobSync(repoDir, Buffer.from(`${pemHeader}\nfake\n`, 'utf8'));
    const secretTree = makeFlatTreeSync(repoDir, [
      { mode: '100644', type: 'blob', oid: secretOid, name: 'leaked.ts' },
    ]);
    await expectPostboxError(
      materializer.materializeFullTreeFromGitTree(repoDir, secretTree, {}, []),
      'BAD_REQUEST',
      /Forbidden credential material detected in source-only bundle entry: leaked\.ts/,
    );
  });
});
