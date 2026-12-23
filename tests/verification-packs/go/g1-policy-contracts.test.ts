import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  validateApprovedProfileManifest,
  type ProfileExpectedEvidence,
  type ProfileResourceBounds,
} from '../../../src/adapters/verification-profiles';
import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import { PostboxError } from '../../../src/domain/errors';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import {
  buildGoProfileManifest,
  buildGoVerificationResult,
  computeGoModuleDigests,
  resolveApprovedGoModuleRoot,
  validateGoCachePolicy,
} from '../../../verification-packs/go/policy';
import type {
  GoEvidencePayload,
  GoModuleWorkspaceConfig,
  GoProfileManifestParams,
  GoToolchainConfig,
} from '../../../verification-packs/go/types';

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `postbox-go-g1-${prefix}-`)));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function caughtPostboxError(fn: () => unknown): PostboxError {
  try {
    fn();
  } catch (err) {
    if (err instanceof PostboxError) return err;
    throw err;
  }
  throw new Error('expected PostboxError to be thrown');
}

const DEFAULT_BOUNDS: ProfileResourceBounds = {
  timeoutMs: 15_000,
  memoryMb: 512,
  cpus: 2,
  pidsLimit: 64,
  maxOutputBytes: 64 * 1024,
};

const DEFAULT_EXPECTED_EVIDENCE: readonly ProfileExpectedEvidence[] = [
  {
    kind: 'go-evidence/v1',
    requiredDigests: ['goModDigest', 'combinedDigest', 'evidenceDigest'],
  },
];

function makeModuleConfig(
  overrides: Partial<GoModuleWorkspaceConfig> = {},
): GoModuleWorkspaceConfig {
  return {
    moduleRoot: 'services/alpha',
    workspaceMode: 'off',
    approvedModuleRoots: ['services/alpha', 'services/beta'],
    ...overrides,
  };
}

function makeToolchainConfig(overrides: Partial<GoToolchainConfig> = {}): GoToolchainConfig {
  return {
    goVersion: '1.24.2',
    goos: 'linux',
    goarch: 'amd64',
    cgoRequired: false,
    buildTags: ['integration', 'synthetic'],
    extraFlags: ['-trimpath', '-mod=readonly', '-count=1', '-p=2'],
    cachePolicy: {
      mode: 'trusted_shared_unset',
    },
    ...overrides,
  };
}

function makeManifestParams(
  overrides: Partial<GoProfileManifestParams> = {},
): GoProfileManifestParams {
  return {
    checkId: 'go.g1-readiness',
    profileVersion: '1.0.0',
    requiredCapabilities: ['go-verifier', 'linux-amd64'],
    resourceBounds: DEFAULT_BOUNDS,
    network: 'none',
    sandboxBoundary: 'linux-cgroup-bwrap-v1',
    expectedEvidence: DEFAULT_EXPECTED_EVIDENCE,
    probeRef: 'go.readiness.probe',
    executorRef: 'go.readiness.exec',
    moduleConfig: makeModuleConfig(),
    toolchain: makeToolchainConfig(),
    selectedPackages: ['./internal/pkgb', './internal/pkga'],
    selectedCases: ['TestBeta', 'TestAlpha'],
    fixtureVersions: { syntheticDb: '17.6.0' },
    ...overrides,
  };
}

function makeCheckInput(overrides: Partial<VerificationCheckInput> = {}): VerificationCheckInput {
  const sha = 'a'.repeat(40);
  const digest = sha256('pin');
  return {
    checkId: 'go.g1-readiness',
    profileVersion: '1.0.0',
    profileDigest: digest,
    policyDigest: sha256('policy'),
    inputDigest: sha256('input'),
    assignmentGeneration: 1,
    requiredChecksDigest: sha256('required'),
    stage: 'work',
    target: {
      kind: 'candidate',
      scopeId: 'scope-synthetic',
      runId: 'run-synthetic',
      taskId: 'task-g1',
      workAttempt: 0,
      originalProducerMemberId: 'member-worker-1',
      originalProducerUserId: 'user-worker-1',
      baseSha: sha,
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: sha256('source'),
    },
    ...overrides,
  } as VerificationCheckInput;
}

function makeEvidencePayload(overrides: Partial<GoEvidencePayload> = {}): GoEvidencePayload {
  const moduleDigests = computeGoModuleDigests({
    goMod: 'module example.test/alpha\n\ngo 1.24.2\n',
    goSum: 'example.test/dep v1.0.0 h1:abc=\n',
    preparedDepsMetadata: { modCacheDigest: sha256('modcache'), offline: true },
  });
  return {
    schemaVersion: 'go-evidence/v1',
    toolchainVersion: '1.24.2',
    goos: 'linux',
    goarch: 'amd64',
    cgoRequired: false,
    buildTags: ['synthetic'],
    extraFlags: ['-trimpath', '-mod=readonly', '-count=1', '-p=2'],
    moduleRoot: 'services/alpha',
    workspaceMode: 'off',
    moduleDigests,
    selectedPackages: ['./internal/pkga'],
    selectedCases: ['TestAlpha'],
    fixtureVersions: { syntheticDb: '17.6.0' },
    counts: { passed: 1, failed: 0, skipped: 0 },
    toolExits: [{ tool: 'go-test', exitCode: 0 }],
    validatorExits: [{ tool: 'json-inventory-validator', exitCode: 0 }],
    ...overrides,
  };
}

describe('resolveApprovedGoModuleRoot', () => {
  it('accepts an exact approved module root with workspaceMode off', () => {
    const resolved = resolveApprovedGoModuleRoot(makeModuleConfig());
    expect(resolved).toEqual({
      moduleRoot: 'services/alpha',
      workspaceMode: 'off',
      goModPath: 'services/alpha/go.mod',
      goSumPath: 'services/alpha/go.sum',
    });
  });

  it('accepts an exact approved root module with approved go.work file', () => {
    const resolved = resolveApprovedGoModuleRoot(
      makeModuleConfig({
        moduleRoot: '.',
        approvedModuleRoots: ['.'],
        workspaceMode: 'approved_file',
        workspaceFile: 'go.work',
        approvedWorkspaceFiles: ['go.work'],
      }),
    );
    expect(resolved).toEqual({
      moduleRoot: '.',
      workspaceMode: 'approved_file',
      workspaceFile: 'go.work',
      goModPath: 'go.mod',
      goSumPath: 'go.sum',
      goWorkSumPath: 'go.work.sum',
    });
  });

  it('rejects unapproved nested go.mod directories instead of prefix-matching', () => {
    const err = caughtPostboxError(() =>
      resolveApprovedGoModuleRoot(
        makeModuleConfig({
          moduleRoot: 'services/alpha/nested',
          approvedModuleRoots: ['services/alpha'],
        }),
      ),
    );
    expect(err.code).toBe('FORBIDDEN');
  });

  it('rejects parent traversal, absolute paths, and Windows drive paths', () => {
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(makeModuleConfig({ moduleRoot: 'services/beta/../alpha' })),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(makeModuleConfig({ moduleRoot: '/abs/services/alpha' })),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(makeModuleConfig({ moduleRoot: 'C:\\services\\alpha' })),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(
          makeModuleConfig({
            workspaceMode: 'approved_file',
            workspaceFile: '../go.work',
            approvedWorkspaceFiles: ['go.work'],
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');
  });

  it('rejects workspace file mismatches and unapproved workspace files', () => {
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(
          makeModuleConfig({
            workspaceMode: 'off',
            workspaceFile: 'go.work',
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(
          makeModuleConfig({
            workspaceMode: 'approved_file',
            workspaceFile: 'other.work',
            approvedWorkspaceFiles: ['go.work'],
          }),
        ),
      ).code,
    ).toBe('FORBIDDEN');
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(
          makeModuleConfig({
            workspaceMode: 'approved_file',
            workspaceFile: 'go.work',
          }),
        ),
      ).code,
    ).toBe('FORBIDDEN');
  });

  it('rejects symlinks and escaping module paths when repoRoot is provided', () => {
    const repoRoot = makeTempDir('repo');
    const outsideDir = makeTempDir('outside');
    mkdirSync(join(outsideDir, 'mod'), { recursive: true });
    writeFileSync(join(outsideDir, 'mod', 'go.mod'), 'module example.test/outside\n', 'utf8');
    mkdirSync(join(repoRoot, 'services'), { recursive: true });
    symlinkSync(join(outsideDir, 'mod'), join(repoRoot, 'services', 'alpha'));

    const err = caughtPostboxError(() =>
      resolveApprovedGoModuleRoot(makeModuleConfig(), { repoRoot }),
    );
    expect(err.code).toBe('FORBIDDEN');

    const cleanRepo = makeTempDir('clean');
    mkdirSync(join(cleanRepo, 'services', 'alpha'), { recursive: true });
    writeFileSync(
      join(cleanRepo, 'services', 'alpha', 'go.mod'),
      'module example.test/alpha\n',
      'utf8',
    );
    expect(resolveApprovedGoModuleRoot(makeModuleConfig(), { repoRoot: cleanRepo }).goModPath).toBe(
      'services/alpha/go.mod',
    );
  });

  it('regression: rejects symlink or non-regular optional go.sum and go.work.sum while allowing absent sums', () => {
    const cleanRepo = makeTempDir('sums-absent');
    mkdirSync(join(cleanRepo, 'services', 'alpha'), { recursive: true });
    writeFileSync(
      join(cleanRepo, 'services', 'alpha', 'go.mod'),
      'module example.test/alpha\n',
      'utf8',
    );
    writeFileSync(join(cleanRepo, 'go.work'), 'go 1.24.2\n\nuse ./services/alpha\n', 'utf8');

    const absents = resolveApprovedGoModuleRoot(
      makeModuleConfig({
        workspaceMode: 'approved_file',
        workspaceFile: 'go.work',
        approvedWorkspaceFiles: ['go.work'],
      }),
      { repoRoot: cleanRepo },
    );
    expect(absents.goSumPath).toBe('services/alpha/go.sum');
    expect(absents.goWorkSumPath).toBe('go.work.sum');

    const outside = makeTempDir('sums-outside');
    writeFileSync(join(outside, 'evil.sum'), 'x', 'utf8');
    symlinkSync(join(outside, 'evil.sum'), join(cleanRepo, 'services', 'alpha', 'go.sum'));
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(makeModuleConfig(), { repoRoot: cleanRepo }),
      ).code,
    ).toBe('FORBIDDEN');

    rmSync(join(cleanRepo, 'services', 'alpha', 'go.sum'));
    mkdirSync(join(cleanRepo, 'go.work.sum'));
    expect(
      caughtPostboxError(() =>
        resolveApprovedGoModuleRoot(
          makeModuleConfig({
            workspaceMode: 'approved_file',
            workspaceFile: 'go.work',
            approvedWorkspaceFiles: ['go.work'],
          }),
          { repoRoot: cleanRepo },
        ),
      ).code,
    ).toBe('FORBIDDEN');
  });
});

describe('validateGoCachePolicy', () => {
  it('accepts trusted_shared_unset when GOCACHE is unset and no custom dir is provided', () => {
    expect(validateGoCachePolicy({ mode: 'trusted_shared_unset' })).toEqual({
      mode: 'trusted_shared_unset',
      goCacheEnv: undefined,
      isSharedTrusted: true,
    });
  });

  it('rejects trusted_shared_unset when GOCACHE is set, per-run dir is given, or boundary is untrusted', () => {
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({ mode: 'trusted_shared_unset', goCacheEnv: '/tmp/run-cache' }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({ mode: 'trusted_shared_unset', goCacheEnv: '' }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'trusted_shared_unset',
          verifierCacheDir: '/var/cache/go',
        }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({ mode: 'trusted_shared_unset', untrustedBoundary: true }),
      ).code,
    ).toBe('FORBIDDEN');
  });

  it('accepts isolated_verifier_persistent outside checkout, scratch, and host cache roots', () => {
    const base = makeTempDir('cache-ok');
    const cacheDir = join(base, 'verifier-go-cache');
    const checkout = join(base, 'checkout');
    const scratch = join(base, 'scratch');
    const hostCache = join(base, 'host-cache');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    mkdirSync(hostCache, { recursive: true });

    expect(
      validateGoCachePolicy({
        mode: 'isolated_verifier_persistent',
        verifierCacheDir: cacheDir,
        approvedVerifierCacheDirs: [cacheDir],
        checkoutRoots: [checkout],
        scratchRoots: [scratch],
        hostCacheRoots: [hostCache],
        untrustedBoundary: true,
      }),
    ).toEqual({
      mode: 'isolated_verifier_persistent',
      goCacheEnv: cacheDir,
      verifierCacheDir: cacheDir,
      isSharedTrusted: false,
    });
  });

  it('rejects per-run cache or writable host cache in isolated mode', () => {
    const base = makeTempDir('cache-bad');
    const checkout = join(base, 'checkout');
    const scratch = join(base, 'scratch');
    const hostCache = join(base, 'host-cache');
    const perRun = join(scratch, 'per-run-cache');
    const insideCheckout = join(checkout, 'go-cache');
    const insideHost = join(hostCache, 'go-build');
    mkdirSync(perRun, { recursive: true });
    mkdirSync(insideCheckout, { recursive: true });
    mkdirSync(insideHost, { recursive: true });

    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
        }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: 'relative/cache',
        }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: perRun,
          approvedVerifierCacheDirs: [perRun],
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
        }),
      ).code,
    ).toBe('FORBIDDEN');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: insideCheckout,
          approvedVerifierCacheDirs: [insideCheckout],
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
        }),
      ).code,
    ).toBe('FORBIDDEN');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: insideHost,
          approvedVerifierCacheDirs: [insideHost],
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
        }),
      ).code,
    ).toBe('FORBIDDEN');

    const linkPath = join(base, 'symlink-cache');
    symlinkSync(hostCache, linkPath);
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: linkPath,
          approvedVerifierCacheDirs: [linkPath],
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
        }),
      ).code,
    ).toBe('FORBIDDEN');
  });

  it('regression: requires affirmative authorization, boundary exclusions, real existing dir, and no symlinked parents in isolated mode', () => {
    const base = makeTempDir('cache-auth');
    const cacheDir = join(base, 'verifier-go-cache');
    const checkout = join(base, 'checkout');
    const scratch = join(base, 'scratch');
    const hostCache = join(base, 'host-cache');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    mkdirSync(hostCache, { recursive: true });

    // Missing boundary exclusions & approval allowlist (reproduces process.cwd() bypass).
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: cacheDir,
          untrustedBoundary: true,
        }),
      ).code,
    ).toBe('FORBIDDEN');

    // Has exclusions, missing approvedVerifierCacheDirs.
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: cacheDir,
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
          untrustedBoundary: true,
        }),
      ).code,
    ).toBe('FORBIDDEN');

    // Missing/nonexistent verifierCacheDir fails closed.
    const missingCache = join(base, 'does-not-exist');
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: missingCache,
          approvedVerifierCacheDirs: [missingCache],
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
          untrustedBoundary: true,
        }),
      ).code,
    ).toBe('FORBIDDEN');

    // Symlinked parent pointing into forbidden hostCache fails closed.
    const nestedHost = join(hostCache, 'sub');
    mkdirSync(nestedHost, { recursive: true });
    const symlinkParent = join(base, 'parent-link');
    symlinkSync(hostCache, symlinkParent);
    expect(
      caughtPostboxError(() =>
        validateGoCachePolicy({
          mode: 'isolated_verifier_persistent',
          verifierCacheDir: join(symlinkParent, 'sub'),
          approvedVerifierCacheDirs: [join(symlinkParent, 'sub')],
          checkoutRoots: [checkout],
          scratchRoots: [scratch],
          hostCacheRoots: [hostCache],
          untrustedBoundary: true,
        }),
      ).code,
    ).toBe('FORBIDDEN');

    // Unreadable directory parent fails closed (if not running as root).
    if (process.getuid && process.getuid() !== 0) {
      const lockedParent = join(base, 'locked');
      const lockedChild = join(lockedParent, 'cache');
      mkdirSync(lockedChild, { recursive: true });
      chmodSync(lockedParent, 0o000);
      try {
        expect(
          caughtPostboxError(() =>
            validateGoCachePolicy({
              mode: 'isolated_verifier_persistent',
              verifierCacheDir: lockedChild,
              approvedVerifierCacheDirs: [lockedChild],
              checkoutRoots: [checkout],
              scratchRoots: [scratch],
              hostCacheRoots: [hostCache],
            }),
          ).code,
        ).toBe('FORBIDDEN');
      } finally {
        chmodSync(lockedParent, 0o700);
      }
    }
  });
});

describe('buildGoProfileManifest', () => {
  it('builds a pinned ApprovedProfileManifest with strict isolation and offline GOTOOLCHAIN', () => {
    const moduleDigests = computeGoModuleDigests({
      goMod: 'module example.test/alpha\n\ngo 1.24.2\n',
      goSum: 'example.test/dep v1.0.0 h1:abc=\n',
    });
    const manifest = buildGoProfileManifest(makeManifestParams({ moduleDigests }));

    expect(manifest.isolation).toEqual({
      network: 'none',
      readOnlyInput: true,
      scratchMode: 'disposable_outside_checkout',
      noGitMetadata: true,
      noHostCredentials: true,
      sandboxBoundary: 'linux-cgroup-bwrap-v1',
    });
    expect(manifest.inputs.gotoolchain).toBe('local');
    expect(manifest.inputs.moduleRoot).toBe('services/alpha');
    expect(manifest.inputs.selectedPackages).toEqual(['./internal/pkga', './internal/pkgb']);
    expect(manifest.inputs.selectedCases).toEqual(['TestAlpha', 'TestBeta']);
    expect(validateApprovedProfileManifest(manifest)).toEqual(manifest);
  });

  it('rejects arbitrary commands, auto-install fields, and disallowed Go flags', () => {
    const withCommand = makeManifestParams() as unknown as Record<string, unknown>;
    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest({
          ...withCommand,
          command: 'go test ./...',
        } as unknown as GoProfileManifestParams),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(makeManifestParams({ extraInputs: { argv: ['sh', '-c', 'id'] } })),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(makeManifestParams({ extraInputs: { autoInstall: true } })),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(
          makeManifestParams({
            toolchain: makeToolchainConfig({ extraFlags: ['-exec=/bin/sh'] }),
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(
          makeManifestParams({
            toolchain: makeToolchainConfig({ extraFlags: ['-vet=off'] }),
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');
  });

  it('regression: rejects forbidden keys inside nested arrays and flag-like selectedPackages', () => {
    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(
          makeManifestParams({
            extraInputs: { nested: [[{ autoInstall: true }]] },
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');

    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(
          makeManifestParams({
            selectedPackages: ['-mod=mod'],
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');

    expect(
      caughtPostboxError(() =>
        buildGoProfileManifest(
          makeManifestParams({
            selectedPackages: ['../escape'],
          }),
        ),
      ).code,
    ).toBe('INVALID_BODY');
  });

  it('rejects invalid or tampered manifest digest via validateApprovedProfileManifest', () => {
    const manifest = buildGoProfileManifest(makeManifestParams());
    expect(
      caughtPostboxError(() =>
        validateApprovedProfileManifest({
          ...manifest,
          profileDigest: '0'.repeat(64),
        }),
      ).code,
    ).toBe('INVALID_BODY');
    expect(
      caughtPostboxError(() =>
        validateApprovedProfileManifest({
          ...manifest,
          inputsDigest: 'f'.repeat(64),
        }),
      ).code,
    ).toBe('INVALID_BODY');
  });
});

describe('computeGoModuleDigests', () => {
  it('computes deterministic SHA-256 digests independent of metadata key order', () => {
    const first = computeGoModuleDigests({
      goMod: 'module example.test/alpha\n\ngo 1.24.2\n',
      goSum: 'example.test/dep v1.0.0 h1:abc=\n',
      goWork: 'go 1.24.2\n\nuse ./services/alpha\n',
      goWorkSum: 'example.test/workdep v1.0.0 h1:def=\n',
      preparedDepsMetadata: { zKey: 'last', aKey: 1, nested: { b: true, a: false } },
    });
    const second = computeGoModuleDigests({
      goMod: 'module example.test/alpha\n\ngo 1.24.2\n',
      goSum: 'example.test/dep v1.0.0 h1:abc=\n',
      goWork: 'go 1.24.2\n\nuse ./services/alpha\n',
      goWorkSum: 'example.test/workdep v1.0.0 h1:def=\n',
      preparedDepsMetadata: { nested: { a: false, b: true }, aKey: 1, zKey: 'last' },
    });

    expect(first).toEqual(second);
    expect(first.goModDigest).toBe(sha256('module example.test/alpha\n\ngo 1.24.2\n'));
    expect(first.goSumDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.goWorkDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.goWorkSumDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.preparedDepsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.combinedDigest).toMatch(/^[0-9a-f]{64}$/);

    const withoutSum = computeGoModuleDigests({
      goMod: 'module example.test/alpha\n\ngo 1.24.2\n',
    });
    const withEmptySum = computeGoModuleDigests({
      goMod: 'module example.test/alpha\n\ngo 1.24.2\n',
      goSum: '',
    });
    expect(withoutSum.combinedDigest).not.toBe(withEmptySum.combinedDigest);
  });

  it('fails closed when goMod content is missing or non-string', () => {
    expect(
      caughtPostboxError(() => computeGoModuleDigests({ goMod: undefined as unknown as string }))
        .code,
    ).toBe('INVALID_BODY');
  });
});

describe('buildGoVerificationResult', () => {
  it('validates A2 VerificationCheckResult binding against sharedDefinition schema', () => {
    const checkInput = makeCheckInput();
    const evidence = makeEvidencePayload();
    const bundle = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence,
    });

    expect(bundle.result.checkId).toBe(checkInput.checkId);
    expect(bundle.result.profileDigest).toBe(checkInput.profileDigest);
    expect(bundle.result.policyDigest).toBe(checkInput.policyDigest);
    expect(bundle.result.inputDigest).toBe(checkInput.inputDigest);
    expect(bundle.result.requiredChecksDigest).toBe(checkInput.requiredChecksDigest);
    expect(bundle.result.evidenceDigest).toBe(bundle.evidenceDigest);
    expect(bundle.result.outcome).toBe('pass');
    expect(bundle.result.reason).toBe('verified_pass');
    expect(bundle.classification.isTrustedPass).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), bundle.result)).toBe(true);
  });

  it('regression: rejects false pass with zero counts/empty exits and prevents unavailable from masking failed assertions', () => {
    const checkInput = makeCheckInput();

    // Selected TestAlpha with all counts zero and both exit lists empty MUST fail closed.
    const emptyPass = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence: makeEvidencePayload({
        selectedCases: ['TestAlpha'],
        counts: { passed: 0, failed: 0, skipped: 0 },
        toolExits: [],
        validatorExits: [],
      }),
    });
    expect(emptyPass.result.outcome).toBe('unknown');
    expect(emptyPass.classification.isTrustedPass).toBe(false);
    expect(emptyPass.classification.isFailClosed).toBe(true);

    // Readiness-only (no selectedCases) with affirmative tool exit still passes without test counts.
    const readinessPass = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence: makeEvidencePayload({
        selectedCases: [],
        counts: { passed: 0, failed: 0, skipped: 0 },
        toolExits: [{ tool: 'go-probe-build', exitCode: 0 }],
        validatorExits: [],
      }),
    });
    expect(readinessPass.result.outcome).toBe('pass');
    expect(readinessPass.classification.isTrustedPass).toBe(true);

    // Unavailable with counts.failed=1 MUST NOT become retryable or lose product failure.
    const maskedFailure = buildGoVerificationResult({
      checkInput,
      outcome: 'unavailable',
      reason: 'runtime_unavailable',
      trusted: true,
      evidence: makeEvidencePayload({
        counts: { passed: 0, failed: 1, skipped: 0 },
        toolExits: [{ tool: 'go-test', exitCode: 1 }],
        validatorExits: [],
      }),
    });
    expect(maskedFailure.result.outcome).toBe('unknown');
    expect(maskedFailure.result.reason).toBe('mixed_observations');
    expect(maskedFailure.classification.isRetainedProductFailure).toBe(true);
    expect(maskedFailure.classification.isRetryableUnavailable).toBe(false);
    expect(maskedFailure.classification.isFailClosed).toBe(true);
  });

  it('regression: binds evidenceDigest to VerificationCheckInput pins and rejects inconsistent combinedDigest', () => {
    const evidence = makeEvidencePayload();
    const inputA = makeCheckInput({ assignmentGeneration: 1 });
    const inputB = makeCheckInput({
      assignmentGeneration: 2,
      target: {
        ...inputA.target,
        commitSha: 'd'.repeat(40),
      },
    } as Partial<VerificationCheckInput>);

    const bundleA = buildGoVerificationResult({
      checkInput: inputA,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence,
    });
    const bundleB = buildGoVerificationResult({
      checkInput: inputB,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence,
    });
    expect(bundleA.evidenceDigest).not.toBe(bundleB.evidenceDigest);

    const tamperedModuleDigests = {
      ...evidence.moduleDigests,
      combinedDigest: 'f'.repeat(64),
    };
    expect(
      caughtPostboxError(() =>
        buildGoVerificationResult({
          checkInput: inputA,
          outcome: 'pass',
          reason: 'verified_pass',
          trusted: true,
          evidence: makeEvidencePayload({ moduleDigests: tamperedModuleDigests }),
        }),
      ).code,
    ).toBe('INVALID_BODY');
  });

  it('fails closed on unknown reason, untrusted observation, or pass contradicting failures', () => {
    const checkInput = makeCheckInput();
    const evidence = makeEvidencePayload();

    const unknownReason = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'invented_reason' as never,
      trusted: true,
      evidence,
    });
    expect(unknownReason.result.outcome).toBe('unknown');
    expect(unknownReason.result.reason).toBe('unknown_reason');
    expect(unknownReason.classification.isFailClosed).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), unknownReason.result)).toBe(true);

    const untrusted = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: false,
      evidence,
    });
    expect(untrusted.result.outcome).toBe('unknown');
    expect(untrusted.result.reason).toBe('untrusted_observation');

    const failingExitEvidence = makeEvidencePayload({
      toolExits: [{ tool: 'go-test', exitCode: 1 }],
    });
    const contradictoryExit = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence: failingExitEvidence,
    });
    expect(contradictoryExit.result.outcome).toBe('unknown');
    expect(contradictoryExit.result.reason).toBe('contradictory_observation');

    const failingCountEvidence = makeEvidencePayload({
      counts: { passed: 1, failed: 1, skipped: 0 },
    });
    const contradictoryCount = buildGoVerificationResult({
      checkInput,
      outcome: 'pass',
      reason: 'verified_pass',
      trusted: true,
      evidence: failingCountEvidence,
    });
    expect(contradictoryCount.result.outcome).toBe('unknown');
    expect(contradictoryCount.result.reason).toBe('contradictory_observation');
    expect(contradictoryCount.classification.isRetainedProductFailure).toBe(true);
  });

  it('rejects missing pins and invalid evidence payloads', () => {
    const evidence = makeEvidencePayload();
    expect(
      caughtPostboxError(() =>
        buildGoVerificationResult({
          checkInput: makeCheckInput({ policyDigest: 'not-a-digest' }),
          outcome: 'pass',
          reason: 'verified_pass',
          trusted: true,
          evidence,
        }),
      ).code,
    ).toBe('INVALID_BODY');

    expect(
      caughtPostboxError(() =>
        buildGoVerificationResult({
          checkInput: makeCheckInput(),
          outcome: 'pass',
          reason: 'verified_pass',
          trusted: true,
          evidence: makeEvidencePayload({ counts: { passed: -1, failed: 0, skipped: 0 } }),
        }),
      ).code,
    ).toBe('INVALID_BODY');
  });
});
