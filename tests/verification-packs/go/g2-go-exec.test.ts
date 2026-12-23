import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  GO_LIST_IMPORT_PATH_FORMAT,
  GO_LIST_INVENTORY_FORMAT,
  buildGoExecutionEnv,
  createGoExecProcessRunner,
  resolveEffectiveGoBuildCache,
  runBoundedGoCommand,
  snapshotModuleSourceDigests,
  verifySourceImmutable,
  withDisposableScratch,
  type GoApprovedToolBinding,
  type GoExecCommandRequest,
  type GoExecRunner,
  type GoExecRunnerOutcome,
  type GoScratchFs,
} from '../../../verification-packs/go/go-exec';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeGoTool(scriptBody?: string): {
  readonly binDir: string;
  readonly tool: GoApprovedToolBinding;
} {
  const binDir = makeTempDir('go-exec-fakebin-');
  const exePath = join(binDir, 'go');
  const content =
    scriptBody ??
    [
      '#!/bin/sh',
      'case "$1" in',
      '  version)',
      '    sleep 5',
      '    ;;',
      '  env)',
      '    i=0',
      '    while [ "$i" -lt 2000 ]; do',
      '      printf "0123456789abcdef0123456789abcdef\\n"',
      '      i=$((i + 1))',
      '    done',
      '    ;;',
      'esac',
      '',
    ].join('\n');
  writeFileSync(exePath, content, { mode: 0o755 });
  const expectedSha256 = createHash('sha256').update(content).digest('hex');
  return {
    binDir,
    tool: {
      executablePath: exePath,
      expectedSha256,
    },
  };
}

function makeTrustedLinuxEnv(scratchDir: string, cacheBase = '/fixture/cache') {
  return buildGoExecutionEnv(
    {
      workspaceMode: 'off',
      cgoRequired: false,
      goos: 'linux',
      goarch: 'amd64',
      xdgCacheHome: cacheBase,
      cachePolicy: {
        mode: 'trusted_shared_unset',
      },
    },
    scratchDir,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('g2-go-exec', () => {
  describe('buildGoExecutionEnv', () => {
    it('leaves GOCACHE unset in trusted_shared_unset mode and resolves identical effective shared cache across two scratches', () => {
      const scratch1 = makeTempDir('go-exec-scratch-1-');
      const scratch2 = makeTempDir('go-exec-scratch-2-');
      const sharedHome = '/fixture/user';

      const env1 = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: false,
          goos: 'linux',
          goarch: 'amd64',
          inheritedPath: '/usr/local/go/bin:/usr/bin',
          cachePolicy: {
            mode: 'trusted_shared_unset',
          },
          baseEnv: {
            GOCACHE: '/fixture/per-run/cache',
            PATH: '/fixture/fallback/bin',
            HOME: sharedHome,
            TMPDIR: '/fixture/tmp',
            GOTOOLCHAIN: 'auto',
            GOPROXY: 'https://proxy.example.invalid',
            GOSUMDB: 'sum.example.invalid',
            GOMAXPROCS: '16',
            GOENV: '/fixture/custom-goenv',
          },
        },
        scratch1,
      );

      const env2 = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: false,
          goos: 'linux',
          goarch: 'amd64',
          cachePolicy: {
            mode: 'trusted_shared_unset',
          },
          baseEnv: {
            HOME: sharedHome,
          },
        },
        scratch2,
      );

      expect(Object.hasOwn(env1, 'GOCACHE')).toBe(false);
      expect(Object.hasOwn(env2, 'GOCACHE')).toBe(false);
      expect(env1.GOTOOLCHAIN).toBe('local');
      expect(env1.GOPROXY).toBe('off');
      expect(env1.GOSUMDB).toBe('off');
      expect(env1.GOMAXPROCS).toBe('2');
      expect(env1.GOENV).toBe('off');
      expect(env1.LANG).toBe('C.UTF-8');
      expect(env1.LC_ALL).toBe('C.UTF-8');
      expect(env1.TMPDIR).toBe(scratch1);
      expect(env1.HOME).toBe(scratch1);
      expect(env1.GOWORK).toBe('off');
      expect(env1.CGO_ENABLED).toBe('0');
      expect(env1.GOOS).toBe('linux');
      expect(env1.GOARCH).toBe('amd64');
      expect(env1.PATH).toBe('/usr/local/go/bin:/usr/bin');

      // Effective resolved shared cache on Linux is identical across both scratches and NOT under scratch.
      expect(env1.XDG_CACHE_HOME).toBe(join(sharedHome, '.cache'));
      expect(env2.XDG_CACHE_HOME).toBe(join(sharedHome, '.cache'));
      expect(resolveEffectiveGoBuildCache(env1, 'linux')).toBe(
        join(sharedHome, '.cache', 'go-build'),
      );
      expect(resolveEffectiveGoBuildCache(env2, 'linux')).toBe(
        join(sharedHome, '.cache', 'go-build'),
      );
      expect(resolveEffectiveGoBuildCache(env1, 'linux')).not.toContain(scratch1);
      expect(resolveEffectiveGoBuildCache(env2, 'linux')).not.toContain(scratch2);

      // Fail closed when no shared cache base can be derived on Linux.
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            goarch: 'amd64',
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratch1,
        ),
      ).toThrow();

      // Fail closed when shared cache base aliases scratchDir or checkoutRoots.
      const checkout = makeTempDir('go-exec-checkout-');
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            goarch: 'amd64',
            xdgCacheHome: join(scratch1, '.cache'),
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratch1,
        ),
      ).toThrow();
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            goarch: 'amd64',
            xdgCacheHome: join(checkout, '.cache'),
            checkoutRoots: [checkout],
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratch1,
        ),
      ).toThrow();

      // Fail closed on darwin where XDG_CACHE_HOME cannot redirect Go away from HOME=scratchDir.
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'darwin',
            goarch: 'arm64',
            xdgCacheHome: join(sharedHome, 'Library', 'Caches'),
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratch1,
        ),
      ).toThrow();
    });

    it('strips host credentials and Git env vars', () => {
      const scratchDir = makeTempDir('go-exec-scrub-');
      const env = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: false,
          goos: 'linux',
          xdgCacheHome: '/fixture/cache',
          cachePolicy: { mode: 'trusted_shared_unset' },
          baseEnv: {
            PATH: '/usr/bin',
            GIT_DIR: '/fixture/repo/.git',
            GIT_WORK_TREE: '/fixture/repo',
            GIT_ASKPASS: '/bin/false',
            GIT_CONFIG_COUNT: '1',
            AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
            AWS_SECRET_ACCESS_KEY: 'secret-value',
            GITHUB_TOKEN: 'ghp_example',
            GH_TOKEN: 'ghp_other',
            DOCKER_HOST: 'unix:///fixture/docker.sock',
            PGPASSWORD: 'db-password',
            PGHOST: 'db.internal',
            SSH_AUTH_SOCK: '/fixture/ssh-agent.sock',
            NPM_TOKEN: 'npm_example',
            CUSTOM_SECRET: 'nope',
            UNLISTED_VAR: 'should-not-leak',
            GOFLAGS: '-mod=mod',
            GOROOT: '/fixture/bad-goroot',
            GOPATH: '/fixture/bad-gopath',
          },
        },
        scratchDir,
      );

      for (const key of [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_ASKPASS',
        'GIT_CONFIG_COUNT',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'DOCKER_HOST',
        'PGPASSWORD',
        'PGHOST',
        'SSH_AUTH_SOCK',
        'NPM_TOKEN',
        'CUSTOM_SECRET',
        'UNLISTED_VAR',
        'GOFLAGS',
        'GOROOT',
        'GOPATH',
      ]) {
        expect(Object.hasOwn(env, key)).toBe(false);
      }
      expect(env.PATH).toBe('/usr/bin');
      expect(env.GOENV).toBe('off');
    });

    it('enforces approved workspace file path and rejects unapproved, conflicting, or symlinked GOWORK', () => {
      const scratchDir = makeTempDir('go-exec-gowork-scratch-');
      const repoRoot = makeTempDir('go-exec-gowork-repo-');
      const outsideRoot = makeTempDir('go-exec-gowork-outside-');
      const approvedWork = join(repoRoot, 'go.work');
      writeFileSync(approvedWork, 'go 1.22\n');

      const outsideWork = join(outsideRoot, 'go.work');
      writeFileSync(outsideWork, 'go 1.22\n');
      const symlinkWork = join(repoRoot, 'linked.work');
      symlinkSync(outsideWork, symlinkWork);

      const symlinkDir = join(repoRoot, 'linked-dir');
      symlinkSync(outsideRoot, symlinkDir);

      const env = buildGoExecutionEnv(
        {
          workspaceMode: 'approved_file',
          workspaceFile: approvedWork,
          approvedWorkspaceFiles: [approvedWork],
          goos: 'linux',
          xdgCacheHome: '/fixture/cache',
          cgoRequired: false,
          cachePolicy: { mode: 'trusted_shared_unset' },
        },
        scratchDir,
      );
      expect(env.GOWORK).toBe(approvedWork);

      const relEnv = buildGoExecutionEnv(
        {
          workspaceMode: 'approved_file',
          workspaceFile: 'go.work',
          approvedWorkspaceFiles: ['go.work'],
          repoRoot,
          goos: 'linux',
          xdgCacheHome: '/fixture/cache',
          cgoRequired: false,
          cachePolicy: { mode: 'trusted_shared_unset' },
        },
        scratchDir,
      );
      expect(relEnv.GOWORK).toBe(approvedWork);

      // Unapproved workspace file
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'approved_file',
            workspaceFile: join(repoRoot, 'other.work'),
            approvedWorkspaceFiles: [approvedWork],
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            cgoRequired: false,
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();

      // workspaceFile supplied when mode is off
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            workspaceFile: approvedWork,
            approvedWorkspaceFiles: [approvedWork],
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            cgoRequired: false,
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();

      // Symlinked workspace file rejected
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'approved_file',
            workspaceFile: symlinkWork,
            approvedWorkspaceFiles: [symlinkWork],
            repoRoot,
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            cgoRequired: false,
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();

      // Symlinked parent directory rejected
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'approved_file',
            workspaceFile: join(symlinkDir, 'go.work'),
            approvedWorkspaceFiles: [join(symlinkDir, 'go.work')],
            repoRoot,
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            cgoRequired: false,
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();
    });

    it('enforces CGO_ENABLED rules', () => {
      const scratchDir = makeTempDir('go-exec-cgo-');
      const env = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: true,
          cCompilerPath: '/usr/bin/cc',
          goos: 'linux',
          xdgCacheHome: '/fixture/cache',
          cachePolicy: { mode: 'trusted_shared_unset' },
        },
        scratchDir,
      );
      expect(env.CGO_ENABLED).toBe('1');
      expect(env.CC).toBe('/usr/bin/cc');

      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: true,
            cgoEnabled: '0',
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();
    });

    it('rejects per-run cache in isolated mode and accepts validated persistent verifier cache', () => {
      const root = makeTempDir('go-exec-cache-');
      const checkoutRoot = join(root, 'checkout');
      const scratchBase = join(root, 'scratch');
      const scratchDir = join(scratchBase, 'run-1');
      const hostCache = join(root, 'host-cache');
      const verifierCache = join(root, 'verifier-cache');
      for (const dir of [checkoutRoot, scratchBase, scratchDir, hostCache, verifierCache]) {
        mkdirSync(dir, { recursive: true });
      }

      const okEnv = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: false,
          cachePolicy: {
            mode: 'isolated_verifier_persistent',
            verifierCacheDir: verifierCache,
            approvedVerifierCacheDirs: [verifierCache],
            checkoutRoots: [checkoutRoot],
            scratchRoots: [scratchBase],
            hostCacheRoots: [hostCache],
          },
        },
        scratchDir,
      );
      expect(okEnv.GOCACHE).toBe(verifierCache);

      // Per-run cache inside scratchDir must be rejected
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            cachePolicy: {
              mode: 'isolated_verifier_persistent',
              verifierCacheDir: scratchDir,
              approvedVerifierCacheDirs: [scratchDir],
              checkoutRoots: [checkoutRoot],
              scratchRoots: [join(root, 'other-scratch')],
              hostCacheRoots: [hostCache],
            },
          },
          scratchDir,
        ),
      ).toThrow();

      // Writable host cache must be rejected
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            cachePolicy: {
              mode: 'isolated_verifier_persistent',
              verifierCacheDir: hostCache,
              approvedVerifierCacheDirs: [hostCache],
              checkoutRoots: [checkoutRoot],
              scratchRoots: [scratchBase],
              hostCacheRoots: [hostCache],
            },
          },
          scratchDir,
        ),
      ).toThrow();

      // Untrusted boundary rejects trusted_shared_unset
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            cachePolicy: {
              mode: 'trusted_shared_unset',
              untrustedBoundary: true,
            },
          },
          scratchDir,
        ),
      ).toThrow();
    });

    it('rejects colliding effective go-build child path and symlink aliases while allowing normal siblings', () => {
      const root = makeTempDir('go-exec-cache-alias-');
      const scratchDir = makeTempDir('go-exec-cache-scratch-');

      // Direct child collision: XDG_CACHE_HOME/go-build IS the checkout root.
      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            xdgCacheHome: '/fixture/cache',
            checkoutRoots: ['/fixture/cache/go-build'],
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();

      // Normal sibling under XDG_CACHE_HOME is allowed and resolves cleanly.
      const siblingEnv = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: false,
          goos: 'linux',
          xdgCacheHome: '/fixture/cache',
          checkoutRoots: ['/fixture/cache/go-build-sibling'],
          cachePolicy: { mode: 'trusted_shared_unset' },
        },
        scratchDir,
      );
      expect(resolveEffectiveGoBuildCache(siblingEnv, 'linux')).toBe('/fixture/cache/go-build');

      // Symlinked cache base parent whose effective go-build child aliases checkout before creation.
      const realCacheParent = join(root, 'real-cache');
      const symlinkCacheBase = join(root, 'link-cache');
      const collidingCheckout = join(realCacheParent, 'go-build');
      mkdirSync(realCacheParent, { recursive: true });
      mkdirSync(collidingCheckout, { recursive: true });
      symlinkSync(realCacheParent, symlinkCacheBase);

      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            xdgCacheHome: symlinkCacheBase,
            checkoutRoots: [collidingCheckout],
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();

      // Symlinked cache base parent aliasing an existing scratch root via non-existent go-build child.
      const realCacheParent2 = join(root, 'real-cache-2');
      const symlinkCacheBase2 = join(root, 'link-cache-2');
      mkdirSync(realCacheParent2, { recursive: true });
      symlinkSync(realCacheParent2, symlinkCacheBase2);
      const nonExistentChildCheckout = join(realCacheParent2, 'go-build');

      expect(() =>
        buildGoExecutionEnv(
          {
            workspaceMode: 'off',
            cgoRequired: false,
            goos: 'linux',
            xdgCacheHome: symlinkCacheBase2,
            checkoutRoots: [nonExistentChildCheckout],
            cachePolicy: { mode: 'trusted_shared_unset' },
          },
          scratchDir,
        ),
      ).toThrow();
    });
  });

  describe('withDisposableScratch', () => {
    it('creates 0o700 scratch dir outside checkout and removes it after execution', async () => {
      const root = makeTempDir('go-exec-ws-');
      const checkout = join(root, 'checkout');
      const scratchBase = join(root, 'scratch-base');
      mkdirSync(checkout);
      mkdirSync(scratchBase);

      let capturedDir = '';
      let capturedMode = 0;

      const res = await withDisposableScratch(
        { scratchBaseDir: scratchBase, checkoutRoots: [checkout] },
        async (dir) => {
          capturedDir = dir;
          capturedMode = statSync(dir).mode & 0o777;
          expect(existsSync(dir)).toBe(true);
          writeFileSync(join(dir, 'temp.txt'), 'ok');
          return 42;
        },
      );

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toBe(42);
        expect(res.cleanedUp).toBe(true);
        expect(res.scratchDir).toBe(capturedDir);
      }
      expect(capturedMode).toBe(0o700);
      expect(existsSync(capturedDir)).toBe(false);
    });

    it('allows valid sibling directory outside checkout and rejects child starting with two dots', async () => {
      const fakeDirStat = {
        isSymbolicLink: () => false,
        isDirectory: () => true,
      } as Stats;

      const identityFs: GoScratchFs = {
        lstat: () => fakeDirStat,
        realpath: (p) => p,
        isDirectory: () => true,
        mkdtemp: (prefix) => `${prefix}created`,
        chmod: () => {},
        removeDir: () => {},
      };

      const childDotDot = await withDisposableScratch(
        {
          scratchBaseDir: '/fixture/repo/..scratch',
          checkoutRoots: ['/fixture/repo'],
          fs: identityFs,
        },
        async () => 'should-never-run',
      );
      expect(childDotDot.ok).toBe(false);
      if (!childDotDot.ok) {
        expect(childDotDot.diagnosticCode).toBe('scratch_inside_checkout');
      }

      const siblingRes = await withDisposableScratch(
        {
          scratchBaseDir: '/fixture/repo-sibling',
          checkoutRoots: ['/fixture/repo'],
          fs: identityFs,
        },
        async (dir) => dir,
      );
      expect(siblingRes.ok).toBe(true);
      if (siblingRes.ok) {
        expect(siblingRes.value).toBe('/fixture/repo-sibling/postbox-go-scratch-created');
      }
    });

    it('rejects unsafe scratch prefixes such as dot and dot-dot', async () => {
      const root = makeTempDir('go-exec-ws-prefix-');
      const checkout = join(root, 'checkout');
      const scratchBase = join(root, 'scratch-base');
      mkdirSync(checkout);
      mkdirSync(scratchBase);

      for (const badPrefix of ['.', '..', '..scratch', 'a/b', '-flag']) {
        const res = await withDisposableScratch(
          { scratchBaseDir: scratchBase, checkoutRoots: [checkout], prefix: badPrefix },
          async () => 'never',
        );
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.diagnosticCode).toBe('invalid_config');
        }
      }
    });

    it('fails closed when scratch is inside checkout or escapes via symlink', async () => {
      const root = makeTempDir('go-exec-ws-escape-');
      const checkout = join(root, 'checkout');
      const insideScratch = join(checkout, 'scratch');
      const symlinkScratch = join(root, 'scratch-link');
      mkdirSync(checkout);
      mkdirSync(insideScratch);
      symlinkSync(insideScratch, symlinkScratch);

      const insideRes = await withDisposableScratch(
        { scratchBaseDir: insideScratch, checkoutRoots: [checkout] },
        async () => 'never',
      );
      expect(insideRes.ok).toBe(false);
      if (!insideRes.ok) {
        expect(insideRes.diagnosticCode).toBe('scratch_inside_checkout');
      }

      const symlinkRes = await withDisposableScratch(
        { scratchBaseDir: symlinkScratch, checkoutRoots: [checkout] },
        async () => 'never',
      );
      expect(symlinkRes.ok).toBe(false);
      if (!symlinkRes.ok) {
        expect(symlinkRes.diagnosticCode).toBe('scratch_inside_checkout');
      }
    });

    it('fails closed when scratch cleanup fails', async () => {
      const root = makeTempDir('go-exec-ws-cleanup-');
      const checkout = join(root, 'checkout');
      const scratchBase = join(root, 'scratch-base');
      mkdirSync(checkout);
      mkdirSync(scratchBase);

      const createdDir = join(scratchBase, 'postbox-go-scratch-test');
      const fakeFs: GoScratchFs = {
        lstat: (p) => statSync(p),
        realpath: (p) => p,
        isDirectory: () => true,
        mkdtemp: () => {
          mkdirSync(createdDir, { recursive: true });
          return createdDir;
        },
        chmod: (p, mode) => chmodSync(p, mode),
        removeDir: () => {
          throw new Error('simulated cleanup failure');
        },
      };

      const res = await withDisposableScratch(
        { scratchBaseDir: scratchBase, checkoutRoots: [checkout], fs: fakeFs },
        async () => 'callback-ok',
      );

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('runtime_unavailable');
        expect(res.diagnosticCode).toBe('scratch_cleanup_failed');
        expect(res.cleanedUp).toBe(false);
      }
    });
  });

  describe('snapshotModuleSourceDigests and verifySourceImmutable', () => {
    it('hashes go.mod, go.sum, go.work, go.work.sum, and .go files while ignoring .git', () => {
      const modRoot = makeTempDir('go-exec-snap-');
      mkdirSync(join(modRoot, 'pkg'), { recursive: true });
      mkdirSync(join(modRoot, '.git'), { recursive: true });
      writeFileSync(join(modRoot, 'go.mod'), 'module example.test/demo\n\ngo 1.22\n');
      writeFileSync(join(modRoot, 'go.sum'), '');
      writeFileSync(join(modRoot, 'go.work'), 'go 1.22\nuse .\n');
      writeFileSync(join(modRoot, 'go.work.sum'), '');
      writeFileSync(join(modRoot, 'pkg', 'main.go'), 'package pkg\n');
      writeFileSync(join(modRoot, '.git', 'ignored.go'), 'package ignored\n');
      writeFileSync(join(modRoot, 'README.md'), 'ignore me\n');

      const snap = snapshotModuleSourceDigests(modRoot);
      expect(Object.keys(snap.files).sort()).toEqual([
        'go.mod',
        'go.sum',
        'go.work',
        'go.work.sum',
        'pkg/main.go',
      ]);
      expect(verifySourceImmutable(snap, snapshotModuleSourceDigests(modRoot)).immutable).toBe(
        true,
      );
    });

    it('fails closed on source mutation during execution', () => {
      const modRoot = makeTempDir('go-exec-mutate-');
      writeFileSync(join(modRoot, 'go.mod'), 'module example.test/demo\n\ngo 1.22\n');
      writeFileSync(join(modRoot, 'main.go'), 'package main\nfunc main() {}\n');
      writeFileSync(join(modRoot, 'old.go'), 'package main\n');

      const before = snapshotModuleSourceDigests(modRoot);

      writeFileSync(join(modRoot, 'main.go'), 'package main\nfunc main() { println(1) }\n');
      writeFileSync(join(modRoot, 'added.go'), 'package main\n');
      rmSync(join(modRoot, 'old.go'));

      const after = snapshotModuleSourceDigests(modRoot);
      const check = verifySourceImmutable(before, after);

      expect(check.immutable).toBe(false);
      expect(check.reason).toBe('contract_or_output_mismatch');
      expect(check.diagnosticCode).toBe('source_mutated');
      expect(check.modified).toEqual(['main.go']);
      expect(check.added).toEqual(['added.go']);
      expect(check.removed).toEqual(['old.go']);
    });

    it('rejects symlinked source files', () => {
      const modRoot = makeTempDir('go-exec-symlink-mod-');
      const outside = makeTempDir('go-exec-symlink-out-');
      const outsideFile = join(outside, 'evil.go');
      writeFileSync(outsideFile, 'package main\n');
      writeFileSync(join(modRoot, 'go.mod'), 'module example.test/demo\n');
      symlinkSync(outsideFile, join(modRoot, 'linked.go'));

      expect(() => snapshotModuleSourceDigests(modRoot)).toThrow();
    });
  });

  describe('runBoundedGoCommand', () => {
    it('enforces -mod=readonly, -p=2, -buildvcs=false, and -count=1 on test using builder-derived env and approved tool binding', async () => {
      const scratchDir = makeTempDir('go-exec-cmd-scratch-');
      const modDir = makeTempDir('go-exec-cmd-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);
      const requests: GoExecCommandRequest[] = [];
      const runner: GoExecRunner = {
        run: vi.fn(async (req: GoExecCommandRequest) => {
          requests.push(req);
          return {
            kind: 'exited' as const,
            exitCode: 0,
            signal: null,
            stdout: 'ok\n',
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
      };

      const res = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'test',
          args: ['-json', './...'],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
        runner,
      );

      expect(res.ok).toBe(true);
      expect(res.diagnosticCode).toBe('ok');
      expect(requests).toHaveLength(1);
      expect(requests[0]!.args).toEqual([
        'test',
        '-mod=readonly',
        '-p=2',
        '-buildvcs=false',
        '-count=1',
        '-json',
        './...',
      ]);
      expect(requests[0]!.env.GOENV).toBe('off');
    });

    it('allows fixed go list -f inventory template and rejects arbitrary -f templates', async () => {
      const scratchDir = makeTempDir('go-exec-list-scratch-');
      const modDir = makeTempDir('go-exec-list-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);
      const requests: GoExecCommandRequest[] = [];
      const runner: GoExecRunner = {
        run: vi.fn(async (req: GoExecCommandRequest) => {
          requests.push(req);
          return {
            kind: 'exited' as const,
            exitCode: 0,
            signal: null,
            stdout: '',
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
      };

      const res1 = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'list',
          args: ['-f', GO_LIST_INVENTORY_FORMAT, './...'],
          cwd: modDir,
          env: safeEnv,
        },
        runner,
      );
      expect(res1.ok).toBe(true);
      expect(requests[0]!.args).toEqual([
        'list',
        '-mod=readonly',
        '-p=2',
        '-buildvcs=false',
        `-f=${GO_LIST_INVENTORY_FORMAT}`,
        './...',
      ]);

      const res2 = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'list',
          args: [`-f=${GO_LIST_IMPORT_PATH_FORMAT}`, './...'],
          cwd: modDir,
          env: safeEnv,
        },
        runner,
      );
      expect(res2.ok).toBe(true);

      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'list',
            args: ['-f', '{{.}}', './...'],
            cwd: modDir,
            env: safeEnv,
          },
          runner,
        ),
      ).rejects.toThrow();
    });

    it('requires explicit safe -o destination on build and rejects missing or symlinked destination', async () => {
      const scratchDir = makeTempDir('go-exec-build-scratch-');
      const outsideDir = makeTempDir('go-exec-build-outside-');
      const modDir = makeTempDir('go-exec-build-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);
      const runner: GoExecRunner = {
        run: vi.fn(async () => ({
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
      };

      // Build without -o must be rejected so Go cannot write binaries into source cwd.
      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'build',
            args: ['./cmd/app'],
            cwd: modDir,
            env: safeEnv,
            scratchDir,
          },
          runner,
        ),
      ).rejects.toThrow();

      // Symlinked target inside scratchDir escaping outside must be rejected.
      const outsideTarget = join(outsideDir, 'app');
      writeFileSync(outsideTarget, '');
      const symlinkTarget = join(scratchDir, 'app');
      symlinkSync(outsideTarget, symlinkTarget);
      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'build',
            args: ['-o', symlinkTarget, './cmd/app'],
            cwd: modDir,
            env: safeEnv,
            scratchDir,
          },
          runner,
        ),
      ).rejects.toThrow();

      // Symlinked parent directory inside scratchDir must be rejected.
      const symlinkParent = join(scratchDir, 'out-link');
      symlinkSync(outsideDir, symlinkParent);
      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'build',
            args: ['-o', join(symlinkParent, 'bin'), './cmd/app'],
            cwd: modDir,
            env: safeEnv,
            scratchDir,
          },
          runner,
        ),
      ).rejects.toThrow();

      // Safe destination inside scratchDir succeeds.
      const safeOutDir = join(scratchDir, 'bin');
      mkdirSync(safeOutDir);
      const okRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'build',
          args: ['-o', join(safeOutDir, 'app'), './cmd/app'],
          cwd: modDir,
          env: safeEnv,
          scratchDir,
        },
        runner,
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.args).toContain(`-o=${join(safeOutDir, 'app')}`);
      expect(okRes.args).toContain('-buildvcs=false');
    });

    it('rejects arbitrary env maps, tampered tool hash, omitted runner, and untrusted direct host spawn', async () => {
      const scratchDir = makeTempDir('go-exec-boundary-scratch-');
      const modDir = makeTempDir('go-exec-boundary-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);
      const runner: GoExecRunner = {
        run: vi.fn(async () => {
          throw new Error('runner must not be called');
        }),
      };

      // Arbitrary unbuilt env map with UNLISTED_VAR rejected
      const arbitraryEnv = {
        ...safeEnv,
        UNLISTED_VAR: 'sneaky',
      };
      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'version',
            args: [],
            cwd: modDir,
            env: arbitraryEnv,
          },
          runner,
        ),
      ).rejects.toThrow();

      // Tampered tool SHA-256 rejected
      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: {
              executablePath: tool.executablePath,
              expectedSha256: '0'.repeat(64),
            },
            executionBoundary: 'in_boundary_runner',
            subcommand: 'version',
            args: [],
            cwd: modDir,
            env: safeEnv,
          },
          runner,
        ),
      ).rejects.toThrow();

      // Omitted runner fails closed even with valid env and tool
      await expect(
        runBoundedGoCommand({
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
        }),
      ).rejects.toThrow();

      // Direct host spawn runner rejected inside in_boundary_runner mode
      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'version',
            args: [],
            cwd: modDir,
            env: safeEnv,
          },
          createGoExecProcessRunner(),
        ),
      ).rejects.toThrow();

      // Untrusted boundary rejects trusted_host_synthetic_only
      await expect(
        runBoundedGoCommand({
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'trusted_host_synthetic_only',
          untrustedBoundary: true,
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
        }),
      ).rejects.toThrow();

      expect(runner.run).not.toHaveBeenCalled();
    });

    it('rejects unapproved Go subcommand or arbitrary flags', async () => {
      const scratchDir = makeTempDir('go-exec-bad-scratch-');
      const modDir = makeTempDir('go-exec-bad-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);
      const runner: GoExecRunner = {
        run: vi.fn(async () => {
          throw new Error('runner must not be called');
        }),
      };

      // Unapproved subcommands
      for (const badSub of ['get', 'install', 'mod', 'run', 'generate', 'tool']) {
        await expect(
          runBoundedGoCommand(
            {
              executablePath: tool.executablePath,
              approvedTool: tool,
              executionBoundary: 'in_boundary_runner',
              subcommand: badSub as never,
              args: [],
              cwd: modDir,
              env: safeEnv,
              timeoutMs: 5_000,
              maxOutputBytes: 4096,
            },
            runner,
          ),
        ).rejects.toThrow();
      }

      // Arbitrary executable
      await expect(
        runBoundedGoCommand(
          {
            executablePath: '/bin/sh',
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'version',
            args: [],
            cwd: modDir,
            env: safeEnv,
            timeoutMs: 5_000,
            maxOutputBytes: 4096,
          },
          runner,
        ),
      ).rejects.toThrow();

      // Unapproved flags and shell metacharacters
      for (const badArgs of [
        ['-mod=mod', './...'],
        ['-mod=vendor', './...'],
        ['-exec=/bin/sh', './...'],
        ['-toolexec=/bin/sh', './...'],
        ['-p=8', './...'],
        ['-count=2', './...'],
        ['-overlay=/fixture/o.json', './...'],
        ['./...;rm -rf /'],
        ['$(whoami)'],
        ['`id`'],
      ]) {
        await expect(
          runBoundedGoCommand(
            {
              executablePath: tool.executablePath,
              approvedTool: tool,
              executionBoundary: 'in_boundary_runner',
              subcommand: 'test',
              args: badArgs,
              cwd: modDir,
              env: safeEnv,
              timeoutMs: 5_000,
              maxOutputBytes: 4096,
            },
            runner,
          ),
        ).rejects.toThrow();
      }

      expect(runner.run).not.toHaveBeenCalled();
    });

    it('rejects non-finite or non-positive timeoutMs and maxOutputBytes bounds', async () => {
      const scratchDir = makeTempDir('go-exec-bounds-scratch-');
      const modDir = makeTempDir('go-exec-bounds-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);
      const runner: GoExecRunner = {
        run: vi.fn(async () => {
          throw new Error('runner must not be called');
        }),
      };

      for (const badBound of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
        await expect(
          runBoundedGoCommand(
            {
              executablePath: tool.executablePath,
              approvedTool: tool,
              executionBoundary: 'in_boundary_runner',
              subcommand: 'version',
              args: [],
              cwd: modDir,
              env: safeEnv,
              maxOutputBytes: badBound,
            },
            runner,
          ),
        ).rejects.toThrow();

        await expect(
          runBoundedGoCommand(
            {
              executablePath: tool.executablePath,
              approvedTool: tool,
              executionBoundary: 'in_boundary_runner',
              subcommand: 'version',
              args: [],
              cwd: modDir,
              env: safeEnv,
              timeoutMs: badBound,
            },
            runner,
          ),
        ).rejects.toThrow();
      }

      expect(runner.run).not.toHaveBeenCalled();
    });

    it('settles boundedly as unreaped failure when child close never fires after timeout', async () => {
      const scratchDir = makeTempDir('go-exec-noclose-scratch-');
      const modDir = makeTempDir('go-exec-noclose-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      const fakeChild = Object.assign(new EventEmitter(), {
        pid: 999999999,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(() => true),
      }) as unknown as ChildProcessWithoutNullStreams;

      const runner = createGoExecProcessRunner({
        postKillGraceMs: 40,
        spawnFn: () => fakeChild,
      });

      const res = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 30,
          maxOutputBytes: 4096,
        },
        runner,
      );

      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.reaped).toBe(false);
      expect(res.diagnosticCode).toBe('execution_interrupted');
    });

    it('enforces timeout with process-group kill and output byte cap via explicit trusted_host_synthetic_only', async () => {
      const scratchDir = makeTempDir('go-exec-real-scratch-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      const timedOut = await runBoundedGoCommand({
        executablePath: tool.executablePath,
        approvedTool: tool,
        executionBoundary: 'trusted_host_synthetic_only',
        subcommand: 'version',
        args: [],
        cwd: scratchDir,
        env: safeEnv,
        timeoutMs: 150,
        maxOutputBytes: 4096,
      });
      expect(timedOut.ok).toBe(false);
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.reaped).toBe(true);
      expect(timedOut.diagnosticCode).toBe('execution_timed_out');

      const truncated = await runBoundedGoCommand({
        executablePath: tool.executablePath,
        approvedTool: tool,
        executionBoundary: 'trusted_host_synthetic_only',
        subcommand: 'env',
        args: ['GOOS'],
        cwd: scratchDir,
        env: safeEnv,
        timeoutMs: 5_000,
        maxOutputBytes: 256,
      });
      expect(truncated.ok).toBe(false);
      expect(truncated.outputTruncated).toBe(true);
      expect(truncated.reaped).toBe(true);
      expect(truncated.diagnosticCode).toBe('output_truncated');
    });

    it('rejects trusted_shared_unset env on untrustedBoundary in runBoundedGoCommand without dispatch while allowing isolated_verifier_persistent', async () => {
      const root = makeTempDir('go-exec-untrusted-');
      const scratchDir = join(root, 'scratch');
      const modDir = join(root, 'mod');
      const verifierCache = join(root, 'verifier-cache');
      const checkout = join(root, 'checkout');
      mkdirSync(scratchDir, { recursive: true });
      mkdirSync(modDir, { recursive: true });
      mkdirSync(verifierCache, { recursive: true });
      mkdirSync(checkout, { recursive: true });

      const { tool } = createFakeGoTool();
      const trustedEnv = makeTrustedLinuxEnv(scratchDir, join(root, 'shared-cache'));
      const runner: GoExecRunner = {
        run: vi.fn(async () => ({
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: 'ok\n',
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
      };

      await expect(
        runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            untrustedBoundary: true,
            subcommand: 'version',
            args: [],
            cwd: modDir,
            env: trustedEnv,
            scratchDir,
          },
          runner,
        ),
      ).rejects.toThrow();
      expect(runner.run).not.toHaveBeenCalled();

      // Positive control: isolated_verifier_persistent is allowed on untrustedBoundary.
      const isolatedEnv = buildGoExecutionEnv(
        {
          workspaceMode: 'off',
          cgoRequired: false,
          goos: 'linux',
          goarch: 'amd64',
          cachePolicy: {
            mode: 'isolated_verifier_persistent',
            untrustedBoundary: true,
            verifierCacheDir: verifierCache,
            approvedVerifierCacheDirs: [verifierCache],
            hostCacheRoots: [join(root, 'host-cache')],
            checkoutRoots: [checkout],
            scratchRoots: [scratchDir],
          },
        },
        scratchDir,
      );
      const okRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          untrustedBoundary: true,
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: isolatedEnv,
          scratchDir,
        },
        runner,
      );
      expect(okRes.ok).toBe(true);
      expect(runner.run).toHaveBeenCalledTimes(1);
    });

    it('fails closed when in_boundary_runner settles after timeoutMs or never settles without reporting unconfirmed cleanup as reaped', async () => {
      const scratchDir = makeTempDir('go-exec-deadline-scratch-');
      const modDir = makeTempDir('go-exec-deadline-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      // Runner settling successfully after timeoutMs=5 must fail closed as unreaped timeout.
      const lateRunner: GoExecRunner = {
        run: vi.fn(
          () =>
            new Promise<GoExecRunnerOutcome>((resolve) => {
              const timer = setTimeout(() => {
                resolve({
                  kind: 'exited' as const,
                  exitCode: 0,
                  signal: null,
                  stdout: 'late-ok\n',
                  stderr: '',
                  outputTruncated: false,
                  timedOut: false,
                  reaped: true,
                });
              }, 70);
              timer.unref?.();
            }),
        ),
      };

      const lateRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 5,
          maxOutputBytes: 4096,
        },
        lateRunner,
      );
      expect(lateRes.ok).toBe(false);
      expect(lateRes.timedOut).toBe(true);
      expect(lateRes.reaped).toBe(false);
      expect(lateRes.diagnosticCode).toBe('execution_interrupted');
      expect(lateRes.stdout).toBe('');

      // Runner that never settles must settle boundedly as unreaped timeout.
      const hangingRunner: GoExecRunner = {
        run: vi.fn(() => new Promise<GoExecRunnerOutcome>(() => {})),
      };
      const hangRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 10,
          maxOutputBytes: 4096,
        },
        hangingRunner,
      );
      expect(hangRes.ok).toBe(false);
      expect(hangRes.timedOut).toBe(true);
      expect(hangRes.reaped).toBe(false);
      expect(hangRes.diagnosticCode).toBe('execution_interrupted');
    });

    it('enforces combined maxOutputBytes cap on in_boundary_runner output and fails closed', async () => {
      const scratchDir = makeTempDir('go-exec-cap-scratch-');
      const modDir = makeTempDir('go-exec-cap-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      // Single stdout exceeding maxOutputBytes=4.
      const stdoutOverCapRunner: GoExecRunner = {
        run: vi.fn(async () => ({
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: '123456789',
          stderr: '',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
      };

      const stdoutRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 5_000,
          maxOutputBytes: 4,
        },
        stdoutOverCapRunner,
      );
      expect(stdoutRes.ok).toBe(false);
      expect(stdoutRes.outputTruncated).toBe(true);
      expect(stdoutRes.diagnosticCode).toBe('output_truncated');
      expect(
        Buffer.byteLength(stdoutRes.stdout, 'utf8') + Buffer.byteLength(stdoutRes.stderr, 'utf8'),
      ).toBeLessThanOrEqual(4);

      // Combined stdout + stderr exceeding maxOutputBytes=6.
      const combinedOverCapRunner: GoExecRunner = {
        run: vi.fn(async () => ({
          kind: 'exited' as const,
          exitCode: 0,
          signal: null,
          stdout: '1234',
          stderr: 'abcd',
          outputTruncated: false,
          timedOut: false,
          reaped: true,
        })),
      };

      const combinedRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 5_000,
          maxOutputBytes: 6,
        },
        combinedOverCapRunner,
      );
      expect(combinedRes.ok).toBe(false);
      expect(combinedRes.outputTruncated).toBe(true);
      expect(combinedRes.diagnosticCode).toBe('output_truncated');
      expect(
        Buffer.byteLength(combinedRes.stdout, 'utf8') +
          Buffer.byteLength(combinedRes.stderr, 'utf8'),
      ).toBeLessThanOrEqual(6);
    });

    it('fails closed when monotonic deadline expires before deadline timer callback fires', async () => {
      const scratchDir = makeTempDir('go-exec-sync-deadline-scratch-');
      const modDir = makeTempDir('go-exec-sync-deadline-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      const blockingRunner: GoExecRunner = {
        run: vi.fn(async () => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 70);
          return {
            kind: 'exited' as const,
            exitCode: 0,
            signal: null,
            stdout: 'ok\n',
            stderr: '',
            outputTruncated: false,
            timedOut: false,
            reaped: true,
          };
        }),
      };

      const res = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'version',
          args: [],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 5,
          maxOutputBytes: 4096,
        },
        blockingRunner,
      );

      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.diagnosticCode).toBe('execution_timed_out');
      expect(res.durationMs).toBeGreaterThanOrEqual(5);
    });

    it('rejects malformed raw runner outcomes before normalization while retaining affirmative failure evidence and capping output', async () => {
      const scratchDir = makeTempDir('go-exec-raw-scratch-');
      const modDir = makeTempDir('go-exec-raw-mod-');
      const { tool } = createFakeGoTool();
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      const runRaw = async (
        raw: unknown,
        opts?: { timeoutMs?: number; maxOutputBytes?: number; delayMs?: number },
      ) => {
        const runner: GoExecRunner = {
          run: vi.fn(async () => {
            if (opts?.delayMs) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, opts.delayMs);
            }
            return raw as GoExecRunnerOutcome;
          }),
        };
        return runBoundedGoCommand(
          {
            executablePath: tool.executablePath,
            approvedTool: tool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'test',
            args: ['-json', '-count=1', '-mod=readonly', '-p=2', '.'],
            cwd: modDir,
            env: safeEnv,
            timeoutMs: opts?.timeoutMs ?? 5_000,
            maxOutputBytes: opts?.maxOutputBytes ?? 4096,
          },
          runner,
        );
      };

      // Positive controls: literal valid completion outcomes remain intact.
      const okRes = await runRaw({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: 'ok\n',
        stderr: '',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.reaped).toBe(true);
      expect(okRes.timedOut).toBe(false);
      expect(okRes.outputTruncated).toBe(false);
      expect(okRes.diagnosticCode).toBe('ok');

      const trueTimeoutRes = await runRaw({
        kind: 'exited',
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '',
        stderr: '',
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(trueTimeoutRes.ok).toBe(false);
      expect(trueTimeoutRes.timedOut).toBe(true);
      expect(trueTimeoutRes.reaped).toBe(true);
      expect(trueTimeoutRes.diagnosticCode).toBe('execution_timed_out');

      const trueTruncRes = await runRaw({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: 'abc',
        stderr: '',
        outputTruncated: true,
        timedOut: false,
        reaped: true,
      });
      expect(trueTruncRes.ok).toBe(false);
      expect(trueTruncRes.outputTruncated).toBe(true);
      expect(trueTruncRes.reaped).toBe(true);
      expect(trueTruncRes.diagnosticCode).toBe('output_truncated');

      const validBase = () => ({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: 'ok\n',
        stderr: '',
        outputTruncated: false,
        timedOut: false,
        reaped: true,
      });

      const malformedFlags: Array<{ label: string; mutate: (r: Record<string, unknown>) => void }> =
        [
          { label: 'timedOut missing', mutate: (r) => delete r.timedOut },
          { label: 'timedOut null', mutate: (r) => (r.timedOut = null) },
          { label: 'timedOut 0', mutate: (r) => (r.timedOut = 0) },
          { label: 'timedOut string false', mutate: (r) => (r.timedOut = 'false') },
          { label: 'timedOut string true', mutate: (r) => (r.timedOut = 'true') },
          { label: 'reaped missing', mutate: (r) => delete r.reaped },
          { label: 'reaped null', mutate: (r) => (r.reaped = null) },
          { label: 'reaped 0', mutate: (r) => (r.reaped = 0) },
          { label: 'reaped string true', mutate: (r) => (r.reaped = 'true') },
          { label: 'reaped string false', mutate: (r) => (r.reaped = 'false') },
          { label: 'outputTruncated missing', mutate: (r) => delete r.outputTruncated },
          { label: 'outputTruncated null', mutate: (r) => (r.outputTruncated = null) },
          { label: 'outputTruncated 0', mutate: (r) => (r.outputTruncated = 0) },
          { label: 'outputTruncated string false', mutate: (r) => (r.outputTruncated = 'false') },
          { label: 'exitCode string', mutate: (r) => (r.exitCode = '0') },
          { label: 'exitCode float', mutate: (r) => (r.exitCode = 1.5) },
          { label: 'exitCode NaN', mutate: (r) => (r.exitCode = Number.NaN) },
          { label: 'signal empty string', mutate: (r) => (r.signal = '') },
          { label: 'signal number', mutate: (r) => (r.signal = 9) },
          { label: 'stdout non-string', mutate: (r) => (r.stdout = 123) },
          { label: 'stderr non-string', mutate: (r) => (r.stderr = null) },
        ];

      for (const variant of malformedFlags) {
        const payload: Record<string, unknown> = validBase();
        variant.mutate(payload);
        const res = await runRaw(payload);
        expect(res.ok, variant.label).toBe(false);
        expect(res.reaped, variant.label).toBe(false);
        expect(res.timedOut, variant.label).toBe(false);
        expect(res.outputTruncated, variant.label).toBe(false);
        expect(res.diagnosticCode, variant.label).toBe('execution_interrupted');
      }

      // Non-object / unknown kind / malformed spawn_error fail closed without throwing.
      const malformedShapes: Array<{ label: string; value: unknown }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'array', value: [] },
        { label: 'primitive', value: 'ok' },
        { label: 'unknown kind', value: { kind: 'other', reaped: true } },
        { label: 'spawn_error missing code', value: { kind: 'spawn_error', reaped: true } },
        {
          label: 'spawn_error bad reaped',
          value: { kind: 'spawn_error', code: 'ENOENT', reaped: 'true' },
        },
        {
          label: 'spawn_error bad message',
          value: { kind: 'spawn_error', code: 'ENOENT', message: 42, reaped: true },
        },
      ];
      for (const shape of malformedShapes) {
        const res = await runRaw(shape.value);
        expect(res.ok, shape.label).toBe(false);
        expect(res.reaped, shape.label).toBe(false);
        expect(res.diagnosticCode, shape.label).toBe('execution_interrupted');
      }

      // Malformed completion with literal timedOut: true must NOT be trusted as confirmed timeout.
      const badReapedWithTimeout = await runRaw({
        kind: 'exited',
        exitCode: 0,
        signal: null,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        timedOut: true,
        reaped: 'true',
      });
      expect(badReapedWithTimeout.ok).toBe(false);
      expect(badReapedWithTimeout.reaped).toBe(false);
      expect(badReapedWithTimeout.timedOut).toBe(false);
      expect(badReapedWithTimeout.diagnosticCode).toBe('execution_interrupted');

      const badExitWithTimeout = await runRaw({
        kind: 'exited',
        exitCode: '0',
        signal: null,
        stdout: '',
        stderr: '',
        outputTruncated: false,
        timedOut: true,
        reaped: true,
      });
      expect(badExitWithTimeout.ok).toBe(false);
      expect(badExitWithTimeout.exitCode).toBeNull();
      expect(badExitWithTimeout.reaped).toBe(false);
      expect(badExitWithTimeout.timedOut).toBe(false);
      expect(badExitWithTimeout.diagnosticCode).toBe('execution_interrupted');

      // Affirmative failure evidence is retained AND combined output is still capped.
      const retainedRes = await runRaw(
        {
          kind: 'exited',
          exitCode: 1,
          signal: null,
          stdout: 'WARNING: DATA RACE ' + 'x'.repeat(64),
          stderr: 'stderr-tail',
          outputTruncated: false,
          timedOut: 'true',
          reaped: true,
        },
        { maxOutputBytes: 24 },
      );
      expect(retainedRes.ok).toBe(false);
      expect(retainedRes.exitCode).toBe(1);
      expect(retainedRes.reaped).toBe(false);
      expect(retainedRes.timedOut).toBe(false);
      expect(retainedRes.outputTruncated).toBe(true);
      expect(retainedRes.diagnosticCode).toBe('execution_interrupted');
      expect(retainedRes.stdout).toContain('DATA RACE');
      expect(
        Buffer.byteLength(retainedRes.stdout, 'utf8') +
          Buffer.byteLength(retainedRes.stderr, 'utf8'),
      ).toBeLessThanOrEqual(24);

      // Real monotonic deadline overrun still sets timedOut=true even when raw timedOut is missing.
      const overrunRes = await runRaw(
        {
          kind: 'exited',
          exitCode: 0,
          signal: null,
          stdout: 'ok\n',
          stderr: '',
          outputTruncated: false,
          reaped: true,
        },
        { timeoutMs: 5, delayMs: 25 },
      );
      expect(overrunRes.ok).toBe(false);
      expect(overrunRes.reaped).toBe(false);
      expect(overrunRes.timedOut).toBe(true);
      expect(overrunRes.diagnosticCode).toBe('execution_interrupted');
    });

    it('preserves runner object identity for host-spawn rejection and post-kill grace lifecycle', async () => {
      const scratchDir = makeTempDir('go-exec-ident-scratch-');
      const modDir = makeTempDir('go-exec-ident-mod-');
      const safeEnv = makeTrustedLinuxEnv(scratchDir);

      // Safe non-existent dummy tool ensures zero possibility of spawning a host binary.
      const missingTool: GoApprovedToolBinding = {
        executablePath: join(modDir, 'go'),
        expectedSha256: '0'.repeat(64),
      };
      const hostRunner = createGoExecProcessRunner();
      await expect(
        runBoundedGoCommand(
          {
            executablePath: missingTool.executablePath,
            approvedTool: missingTool,
            executionBoundary: 'in_boundary_runner',
            subcommand: 'version',
            args: [],
            cwd: modDir,
            env: safeEnv,
            timeoutMs: 100,
            maxOutputBytes: 4096,
          },
          hostRunner,
        ),
      ).rejects.toThrow(/direct host spawn runner/);

      // Delayed fake close after kill must respect postKillGraceMs and retain failure stdout.
      const { tool } = createFakeGoTool();
      const events: string[] = [];
      const graceRunner = createGoExecProcessRunner({
        postKillGraceMs: 80,
        spawnFn: () => {
          const child = Object.assign(new EventEmitter(), {
            pid: undefined,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill: vi.fn(() => {
              events.push('kill');
              setTimeout(() => {
                events.push('close');
                child.emit('close', 1, null);
              }, 10);
              return true;
            }),
          }) as unknown as ChildProcessWithoutNullStreams;
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from('WARNING: DATA RACE\n', 'utf8'));
          });
          return child;
        },
      });

      const graceRes = await runBoundedGoCommand(
        {
          executablePath: tool.executablePath,
          approvedTool: tool,
          executionBoundary: 'in_boundary_runner',
          subcommand: 'test',
          args: ['-json', '-count=1', '-mod=readonly', '-p=2', '.'],
          cwd: modDir,
          env: safeEnv,
          timeoutMs: 100,
          maxOutputBytes: 4096,
        },
        graceRunner,
      );
      events.push('result');
      expect(events).toEqual(['kill', 'close', 'result']);
      expect(graceRes.timedOut).toBe(true);
      expect(graceRes.reaped).toBe(true);
      expect(graceRes.exitCode).toBe(1);
      expect(graceRes.stdout).toContain('DATA RACE');
    });
  });
});
