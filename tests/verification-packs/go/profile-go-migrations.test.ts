import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import {
  DEFAULT_GO_G4_CHECK_ID,
  GO_G4_REAL_SMOKE_ENV,
  checkRealPostgres176Prerequisites,
  createGoMigrationProfile,
  createGoMigrationProfileFromConfig,
  runGoMigrationCheck,
  validateEphemeralPostgresEndpoint,
  type EphemeralPostgresFixtureAdapter,
  type EphemeralPostgresFixtureHandle,
  type GoMigrationConfig,
  type MigrationShardRunnerAdapter,
} from '../../../verification-packs/go/g4-migrations';
import {
  defaultGoScratchFs,
  snapshotModuleSourceDigests,
  type GoScratchFs,
} from '../../../verification-packs/go/go-exec';
import { computeGoModuleDigests } from '../../../verification-packs/go/policy';

const REAL_SMOKE = process.env[GO_G4_REAL_SMOKE_ENV] === '1';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSyntheticMigrationRepo(repoRoot: string): string {
  mkdirSync(join(repoRoot, 'migrations'), { recursive: true });
  writeFileSync(join(repoRoot, 'go.mod'), 'module example.test/migdemo\n\ngo 1.22\n');
  writeFileSync(
    join(repoRoot, 'migrations', '001_init.sql'),
    'CREATE TABLE items (id INT PRIMARY KEY);\n',
  );
  writeFileSync(
    join(repoRoot, 'migrations', '002_index.sql'),
    'CREATE INDEX idx_items_id ON items (id);\n',
  );
  return repoRoot;
}

function makeDefaultConfig(overrides?: {
  readonly repoRoot?: string;
  readonly scratchBaseDir?: string;
  readonly postgresVersion?: string;
  readonly shardId?: string;
  readonly migrationAdapterRef?: string;
  readonly expectedMigrationCount?: number;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}): {
  readonly repoRoot: string;
  readonly scratchBaseDir: string;
  readonly config: GoMigrationConfig;
} {
  const repoRoot = overrides?.repoRoot ?? makeTempDir('go-g4-repo-');
  const scratchBaseDir = overrides?.scratchBaseDir ?? makeTempDir('go-g4-scratch-');
  createSyntheticMigrationRepo(repoRoot);
  const goMod = readFileSync(join(repoRoot, 'go.mod'), 'utf8');
  return {
    repoRoot,
    scratchBaseDir,
    config: {
      repoRoot,
      checkoutRoots: [repoRoot],
      scratchBaseDir,
      postgresVersion: overrides?.postgresVersion ?? '17.6',
      shardId: overrides?.shardId ?? 'shard-01',
      migrationAdapterRef: overrides?.migrationAdapterRef ?? 'go-migration-shard-runner',
      expectedMigrationCount: overrides?.expectedMigrationCount ?? 2,
      ...(overrides?.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
      ...(overrides?.maxOutputBytes !== undefined
        ? { maxOutputBytes: overrides.maxOutputBytes }
        : {}),
      moduleConfig: {
        moduleRoot: '.',
        workspaceMode: 'off',
        approvedModuleRoots: ['.'],
      },
      moduleDigests: computeGoModuleDigests({ goMod }),
      toolchain: {
        goVersion: 'go1.26.6',
        goos: 'linux',
        goarch: 'amd64',
        cgoRequired: false,
        buildTags: [],
        extraFlags: ['-mod=readonly', '-p=2', '-buildvcs=false', '-count=1'],
        cachePolicy: { mode: 'trusted_shared_unset' },
      },
    },
  };
}

function makeCheckInput(
  config: GoMigrationConfig,
  overrides?: Record<string, unknown>,
): VerificationCheckInput {
  const manifest = createGoMigrationProfileFromConfig(config);
  return {
    checkId: manifest.checkId,
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    policyDigest: 'b'.repeat(64),
    inputDigest: 'c'.repeat(64),
    assignmentGeneration: 1,
    requiredChecksDigest: 'd'.repeat(64),
    stage: 'work',
    target: {
      kind: 'candidate',
      scopeId: 'scope-g4-synthetic',
      runId: 'run-g4-synthetic',
      taskId: 'task-g4-synthetic',
      workAttempt: 0,
      originalProducerMemberId: 'member-g4-synthetic',
      originalProducerUserId: 'user-g4-synthetic',
      baseSha: 'a'.repeat(40),
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: 'e'.repeat(64),
    },
    ...overrides,
  } as VerificationCheckInput;
}

function makeHealthyFixture(tracker?: {
  started?: number;
  probed?: number;
  tornDown?: number;
  version?: string;
  ready?: boolean;
  endpointOverride?: (scratchDir: string) => EphemeralPostgresFixtureHandle['endpoint'];
  dsnOverride?: (scratchDir: string) => string;
  startStatus?: 'started' | 'unavailable';
  startErrorCode?: string;
  teardownCleanedUp?: boolean;
  teardownThrows?: boolean;
  lastEnv?: Readonly<Record<string, string>>;
}): EphemeralPostgresFixtureAdapter {
  return {
    adapterRef: 'ephemeral-pg-fixture',
    async start(ctx) {
      if (tracker) {
        tracker.started = (tracker.started ?? 0) + 1;
        tracker.lastEnv = ctx.env;
      }
      if (tracker?.startStatus === 'unavailable') {
        return {
          status: 'unavailable',
          exitCode: 1,
          ...(tracker.startErrorCode !== undefined ? { errorCode: tracker.startErrorCode } : {}),
          diagnostic: 'postgres failed to start',
        };
      }
      const endpoint = tracker?.endpointOverride
        ? tracker.endpointOverride(ctx.scratchDir)
        : { kind: 'tcp' as const, host: '127.0.0.1', port: 55432 };
      const dsn = tracker?.dsnOverride
        ? tracker.dsnOverride(ctx.scratchDir)
        : 'postgres://postgres@127.0.0.1:55432/g4_test?sslmode=disable';
      return {
        status: 'started',
        exitCode: 0,
        handle: {
          fixtureId: 'pg-fixture-1',
          endpoint,
          dsn,
          detectedVersion: tracker?.version ?? '17.6',
          ready: tracker?.ready ?? true,
        },
      };
    },
    async probeReadiness(_handle, _ctx) {
      if (tracker) tracker.probed = (tracker.probed ?? 0) + 1;
      const ready = tracker?.ready ?? true;
      return {
        version: tracker?.version ?? '17.6',
        ready,
        exitCode: ready ? 0 : 1,
      };
    },
    async teardown(_handle, _ctx) {
      if (tracker) tracker.tornDown = (tracker.tornDown ?? 0) + 1;
      if (tracker?.teardownThrows) {
        throw new Error('simulated pg teardown crash');
      }
      return {
        cleanedUp: tracker?.teardownCleanedUp ?? true,
        exitCode: tracker?.teardownCleanedUp === false ? 1 : 0,
      };
    },
  };
}

function makePassingRunner(
  adapterRef = 'go-migration-shard-runner',
  tracker?: { calls?: number; lastEnv?: Readonly<Record<string, string>>; lastDsn?: string },
): MigrationShardRunnerAdapter {
  return {
    adapterRef,
    async runShard(ctx) {
      if (tracker) {
        tracker.calls = (tracker.calls ?? 0) + 1;
        tracker.lastEnv = ctx.env;
        tracker.lastDsn = ctx.dsn;
      }
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        reaped: true,
        outputTruncated: false,
        stdout: 'applied 2 migrations\n',
        stderr: '',
        validation: {
          valid: true,
          expectedCount: 2,
          appliedCount: 2,
          expectedInventory: ['001_init.sql', '002_index.sql'],
          appliedInventory: ['001_init.sql', '002_index.sql'],
        },
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('g4-migrations', () => {
  it('builds an approved #79 migration profile manifest pinning postgresVersion, shardId, migrationAdapterRef, and loopback_isolated', () => {
    const { config } = makeDefaultConfig();
    const manifest = createGoMigrationProfile({
      network: 'loopback_isolated',
      postgresVersion: config.postgresVersion,
      shardId: config.shardId,
      migrationAdapterRef: config.migrationAdapterRef,
      expectedMigrationCount: config.expectedMigrationCount,
      moduleConfig: config.moduleConfig,
      toolchain: config.toolchain,
      moduleDigests: config.moduleDigests,
    });

    expect(manifest.checkId).toBe(DEFAULT_GO_G4_CHECK_ID);
    expect(manifest.isolation.network).toBe('loopback_isolated');
    expect(manifest.isolation.readOnlyInput).toBe(true);
    expect(manifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(manifest.isolation.noGitMetadata).toBe(true);
    expect(manifest.isolation.noHostCredentials).toBe(true);
    expect(manifest.inputs.postgresVersion).toBe('17.6');
    expect(manifest.inputs.shardId).toBe('shard-01');
    expect(manifest.inputs.migrationAdapterRef).toBe('go-migration-shard-runner');
    expect((manifest.inputs.fixtureVersions as Record<string, string>).postgresql).toBe('17.6');

    // Non-loopback_isolated network modes must be rejected.
    expect(() =>
      createGoMigrationProfile({
        network: 'none',
        postgresVersion: '17.6',
        shardId: 'shard-01',
        migrationAdapterRef: 'go-migration-shard-runner',
        moduleConfig: config.moduleConfig,
        toolchain: config.toolchain,
      }),
    ).toThrow(/loopback_isolated/);

    // Arbitrary command string as migrationAdapterRef must be rejected.
    expect(() =>
      createGoMigrationProfile({
        network: 'loopback_isolated',
        postgresVersion: '17.6',
        shardId: 'shard-01',
        migrationAdapterRef: 'sh -c "psql $DATABASE_URL"',
        moduleConfig: config.moduleConfig,
        toolchain: config.toolchain,
      }),
    ).toThrow(/migrationAdapterRef/);

    // Invalid postgresVersion token must be rejected.
    expect(() =>
      createGoMigrationProfile({
        network: 'loopback_isolated',
        postgresVersion: '17.6; rm -rf /',
        shardId: 'shard-01',
        migrationAdapterRef: 'go-migration-shard-runner',
        moduleConfig: config.moduleConfig,
        toolchain: config.toolchain,
      }),
    ).toThrow(/postgresVersion/);
  });

  it('rejects mismatched manifest identity, wrong stage, and mismatched migrationAdapterRef before fixture launch', async () => {
    const { config } = makeDefaultConfig();
    const tracker: { started?: number } = {};
    const fixture = makeHealthyFixture(tracker);
    const runner = makePassingRunner('go-migration-shard-runner');

    await expect(
      runGoMigrationCheck(makeCheckInput(config, { profileDigest: 'f'.repeat(64) }), config, {
        fixtureAdapter: fixture,
        migrationRunner: runner,
      }),
    ).rejects.toThrow();

    await expect(
      runGoMigrationCheck(makeCheckInput(config, { stage: 'review' }), config, {
        fixtureAdapter: fixture,
        migrationRunner: runner,
      }),
    ).rejects.toThrow();

    await expect(
      runGoMigrationCheck(makeCheckInput(config), config, {
        fixtureAdapter: fixture,
        migrationRunner: makePassingRunner('wrong-runner-ref'),
      }),
    ).rejects.toThrow(/migrationAdapterRef/);

    expect(tracker.started ?? 0).toBe(0);
  });

  it('returns unavailable when non-starting fixture fails to launch and still cleans up scratch', async () => {
    const { config, scratchBaseDir } = makeDefaultConfig();
    const fixtureTracker: { started?: number; probed?: number; tornDown?: number } = {};
    const runnerTracker: { calls?: number } = {};
    const createdScratchDirs: string[] = [];
    const removedScratchDirs: string[] = [];
    const scratchFs: GoScratchFs = {
      ...defaultGoScratchFs,
      mkdtemp(prefix) {
        const dir = defaultGoScratchFs.mkdtemp(prefix);
        createdScratchDirs.push(dir);
        return dir;
      },
      removeDir(target) {
        removedScratchDirs.push(target);
        defaultGoScratchFs.removeDir(target);
      },
    };

    const res = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ ...fixtureTracker, startStatus: 'unavailable' }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
      scratchFs,
    });

    expect(res.overall.result.outcome).toBe('unavailable');
    expect(res.overall.result.reason).toBe('fixture_unavailable');
    expect(res.diagnosticCode).toBe('fixture_start_failed');
    expect(res.overall.classification.isRetainedProductFailure).toBe(false);
    expect(res.scratchCleanedUp).toBe(true);
    expect(res.cleanupFailed).toBe(false);
    expect(runnerTracker.calls ?? 0).toBe(0);
    expect(createdScratchDirs).toHaveLength(1);
    expect(createdScratchDirs[0]!.startsWith(scratchBaseDir)).toBe(true);
    expect(removedScratchDirs).toContain(createdScratchDirs[0]);
    expect(conforms(sharedDefinition('VerificationCheckResult'), res.overall.result)).toBe(true);

    // ENOENT missing PostgreSQL binary reports runtime_unavailable separately.
    const missingBinRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ startStatus: 'unavailable', startErrorCode: 'ENOENT' }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(missingBinRes.overall.result.outcome).toBe('unavailable');
    expect(missingBinRes.overall.result.reason).toBe('runtime_unavailable');
    expect(missingBinRes.diagnosticCode).toBe('postgres_unavailable');
    expect(runnerTracker.calls ?? 0).toBe(0);
  });

  it('rejects host container sockets, non-loopback endpoints, and external/production DSNs fail-closed as sandbox_denied', async () => {
    const { config } = makeDefaultConfig();
    const scratchDir = makeTempDir('go-g4-sock-');

    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'unix_socket', socketDir: '/var/run/docker.sock' },
        'postgres:///postgres?host=/var/run/docker.sock',
        scratchDir,
      ).ok,
    ).toBe(false);

    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'unix_socket', socketDir: '/run/podman' },
        'postgres:///postgres?host=/run/podman',
        scratchDir,
      ).ok,
    ).toBe(false);

    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: 'db.prod.example.com', port: 5432 },
        'postgres://user:secret@db.prod.example.com:5432/prod',
        scratchDir,
      ).ok,
    ).toBe(false);

    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: '0.0.0.0', port: 5432 },
        'postgres://postgres@0.0.0.0:5432/test',
        scratchDir,
      ).ok,
    ).toBe(false);

    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: '127.0.0.1', port: 55432 },
        'postgres://postgres@127.0.0.1:55432/test?sslmode=disable',
        scratchDir,
      ).ok,
    ).toBe(true);

    // End-to-end: fixture returning /var/run/docker.sock must fail closed as sandbox_denied,
    // still tear down, and never dispatch migration shard.
    const fixtureTracker: { tornDown?: number } = {};
    const runnerTracker: { calls?: number } = {};
    const sockRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({
        ...fixtureTracker,
        endpointOverride: () => ({ kind: 'unix_socket', socketDir: '/var/run/docker.sock' }),
        dsnOverride: () => 'postgres:///g4_test?host=/var/run/docker.sock',
      }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(sockRes.overall.result.outcome).toBe('unavailable');
    expect(sockRes.overall.result.reason).toBe('sandbox_denied');
    expect(sockRes.diagnosticCode).toBe('sandbox_denied');
    expect(runnerTracker.calls ?? 0).toBe(0);
    expect(sockRes.fixtureCleanedUp).toBe(true);
    expect(sockRes.scratchCleanedUp).toBe(true);

    // End-to-end: external DSN on loopback endpoint also denied.
    const extDsnRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({
        dsnOverride: () => 'postgres://prod:pass@prod.db.internal:5432/app',
      }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(extDsnRes.overall.result.outcome).toBe('unavailable');
    expect(extDsnRes.overall.result.reason).toBe('sandbox_denied');
    expect(runnerTracker.calls ?? 0).toBe(0);
  });

  it('returns unavailable on PostgreSQL version mismatch (non-17.6) or unready fixture without running migration shard and still cleans up', async () => {
    const { config } = makeDefaultConfig();
    const mismatchTracker: { tornDown?: number } = {};
    const runnerTracker: { calls?: number } = {};

    const mismatchRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ version: '16.4', ...mismatchTracker }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(mismatchRes.overall.result.outcome).toBe('unavailable');
    expect(mismatchRes.overall.result.reason).toBe('fixture_unavailable');
    expect(mismatchRes.diagnosticCode).toBe('postgres_version_mismatch');
    expect(mismatchRes.detectedPostgresVersion).toBe('16.4');
    expect(mismatchRes.fixtureCleanedUp).toBe(true);
    expect(mismatchRes.scratchCleanedUp).toBe(true);
    expect(mismatchRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(runnerTracker.calls ?? 0).toBe(0);

    const notReadyRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ version: '17.6', ready: false }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(notReadyRes.overall.result.outcome).toBe('unavailable');
    expect(notReadyRes.overall.result.reason).toBe('fixture_unavailable');
    expect(notReadyRes.diagnosticCode).toBe('fixture_not_ready');
    expect(notReadyRes.fixtureCleanedUp).toBe(true);
    expect(notReadyRes.scratchCleanedUp).toBe(true);
    expect(runnerTracker.calls ?? 0).toBe(0);
  });

  it('returns assertion_failure when broken migration fails on healthy 17.6 fixture and still cleans up', async () => {
    const { config } = makeDefaultConfig();
    const fixtureTracker: { tornDown?: number } = {};
    const brokenRunner: MigrationShardRunnerAdapter = {
      adapterRef: 'go-migration-shard-runner',
      async runShard() {
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: 'ERROR: syntax error at or near "CREAT"\n',
          validation: {
            valid: false,
            expectedCount: 2,
            appliedCount: 1,
            expectedInventory: ['001_init.sql', '002_index.sql'],
            appliedInventory: ['001_init.sql'],
            failedMigration: '002_index.sql',
            reason: 'assertion_failed',
          },
        };
      },
    };

    const res = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(fixtureTracker),
      migrationRunner: brokenRunner,
    });

    expect(res.overall.result.outcome).toBe('assertion_failure');
    expect(res.overall.result.reason).toBe('assertion_failed');
    expect(res.overall.classification.isRetainedProductFailure).toBe(true);
    expect(res.fixtureCleanedUp).toBe(true);
    expect(res.scratchCleanedUp).toBe(true);
    expect(res.cleanupFailed).toBe(false);
    expect(res.expectedMigrationCount).toBe(2);
    expect(res.appliedMigrationCount).toBe(1);
    expect(res.overall.evidence.fixtureVersions.postgresql).toBe('17.6');
    expect(
      res.overall.evidence.toolExits.some(
        (e) => e.tool === 'go:migration-shard' && e.exitCode === 1,
      ),
    ).toBe(true);
    expect(
      res.overall.evidence.validatorExits.some(
        (e) => e.tool === 'validator:migration-shard' && e.exitCode === 1,
      ),
    ).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), res.overall.result)).toBe(true);
  });

  it('fails closed on migration count mismatch, missing validation report, and source mutation on healthy 17.6 fixture', async () => {
    const { config, repoRoot } = makeDefaultConfig();

    // 1. Exit 0 but applied count != expected count must fail closed as assertion_failure.
    const countMismatchRunner: MigrationShardRunnerAdapter = {
      adapterRef: 'go-migration-shard-runner',
      async runShard() {
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'applied 1 migration\n',
          stderr: '',
          validation: {
            valid: true,
            expectedCount: 2,
            appliedCount: 1,
          },
        };
      },
    };
    const countRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: countMismatchRunner,
    });
    expect(countRes.overall.result.outcome).toBe('assertion_failure');
    expect(countRes.diagnosticCode).toBe('migration_count_mismatch');
    expect(countRes.fixtureCleanedUp).toBe(true);
    expect(countRes.scratchCleanedUp).toBe(true);

    // 2. Exit 0 with missing structured validation report fails closed as unknown/missing_evidence.
    const missingReportRunner: MigrationShardRunnerAdapter = {
      adapterRef: 'go-migration-shard-runner',
      async runShard() {
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
        };
      },
    };
    const missingRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: missingReportRunner,
    });
    expect(missingRes.overall.result.outcome).toBe('unknown');
    expect(missingRes.overall.result.reason).toBe('missing_evidence');
    expect(missingRes.diagnosticCode).toBe('missing_validation_report');

    // 3. Mutating migration source file during shard run fails closed as source_mutated.
    const mutatingRunner: MigrationShardRunnerAdapter = {
      adapterRef: 'go-migration-shard-runner',
      async runShard() {
        writeFileSync(
          join(repoRoot, 'migrations', '001_init.sql'),
          'CREATE TABLE items (id BIGINT PRIMARY KEY);\n',
        );
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'applied 2 migrations\n',
          stderr: '',
          validation: { valid: true, expectedCount: 2, appliedCount: 2 },
        };
      },
    };
    const mutRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: mutatingRunner,
    });
    expect(mutRes.sourceImmutable).toBe(false);
    expect(mutRes.diagnosticCode).toBe('source_mutated');
    expect(mutRes.overall.result.outcome).toBe('assertion_failure');
  });

  it('fails closed on fixture teardown failure or scratch cleanup failure with cleanupFailed=true (never green)', async () => {
    const { config } = makeDefaultConfig();

    const teardownFailRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ teardownCleanedUp: false }),
      migrationRunner: makePassingRunner(),
    });
    expect(teardownFailRes.overall.result.outcome).toBe('unavailable');
    expect(teardownFailRes.overall.classification.isTrustedPass).toBe(false);
    expect(teardownFailRes.fixtureCleanedUp).toBe(false);
    expect(teardownFailRes.cleanupFailed).toBe(true);
    expect(teardownFailRes.diagnosticCode).toBe('cleanup_failed');

    const teardownThrowRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ teardownThrows: true }),
      migrationRunner: makePassingRunner(),
    });
    expect(teardownThrowRes.overall.result.outcome).toBe('unavailable');
    expect(teardownThrowRes.overall.classification.isTrustedPass).toBe(false);
    expect(teardownThrowRes.fixtureCleanedUp).toBe(false);
    expect(teardownThrowRes.cleanupFailed).toBe(true);

    const scratchCleanupFailFs: GoScratchFs = {
      ...defaultGoScratchFs,
      removeDir() {
        throw new Error('simulated scratch cleanup error');
      },
    };
    const scratchFailRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: makePassingRunner(),
      scratchFs: scratchCleanupFailFs,
    });
    expect(scratchFailRes.overall.result.outcome).toBe('unavailable');
    expect(scratchFailRes.overall.classification.isTrustedPass).toBe(false);
    expect(scratchFailRes.scratchCleanedUp).toBe(false);
    expect(scratchFailRes.cleanupFailed).toBe(true);
  });

  it('passes on healthy 17.6 fixture with valid migration shard, scrubbed env, immutable source, verified cleanup, and A2-valid result', async () => {
    const { config, repoRoot } = makeDefaultConfig();
    const beforeSnap = snapshotModuleSourceDigests(repoRoot);
    const fixtureTracker: {
      started?: number;
      probed?: number;
      tornDown?: number;
      lastEnv?: Readonly<Record<string, string>>;
    } = {};
    const runnerTracker: {
      calls?: number;
      lastEnv?: Readonly<Record<string, string>>;
      lastDsn?: string;
    } = {};

    const res = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(fixtureTracker),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
      baseEnv: {
        PATH: '/usr/bin:/bin',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        PGPASSFILE: '/root/.pgpass',
        DATABASE_URL: 'postgres://prod:secret@external.db:5432/prod',
        GITHUB_TOKEN: 'should-be-stripped',
      },
    });

    expect(res.overall.result.outcome).toBe('pass');
    expect(res.overall.result.reason).toBe('verified_pass');
    expect(res.overall.classification.isTrustedPass).toBe(true);
    expect(res.fixtureVersion).toBe('postgresql:17.6');
    expect(res.shardId).toBe('shard-01');
    expect(res.detectedPostgresVersion).toBe('17.6');
    expect(res.expectedMigrationCount).toBe(2);
    expect(res.appliedMigrationCount).toBe(2);
    expect(res.fixtureCleanedUp).toBe(true);
    expect(res.scratchCleanedUp).toBe(true);
    expect(res.cleanupFailed).toBe(false);
    expect(res.sourceImmutable).toBe(true);
    expect(res.diagnosticCode).toBe('ok');
    expect(snapshotModuleSourceDigests(repoRoot).combinedDigest).toBe(beforeSnap.combinedDigest);
    expect(runnerTracker.lastEnv?.DOCKER_HOST).toBeUndefined();
    expect(runnerTracker.lastEnv?.PGPASSFILE).toBeUndefined();
    expect(runnerTracker.lastEnv?.DATABASE_URL).toBeUndefined();
    expect(runnerTracker.lastEnv?.GITHUB_TOKEN).toBeUndefined();
    expect(runnerTracker.lastEnv?.GOTOOLCHAIN).toBe('local');
    expect(runnerTracker.lastEnv?.GOPROXY).toBe('off');
    expect(conforms(sharedDefinition('VerificationCheckResult'), res.overall.result)).toBe(true);
    expect(res.overall.evidence.fixtureVersions.postgresql).toBe('17.6');
    expect(res.overall.evidence.fixtureVersions.shardId).toBe('shard-01');
    expect(res.overall.evidence.counts.passed).toBe(2);
    expect(res.overall.evidence.counts.failed).toBe(0);
  });

  it('rejects mismatched DSN port, ambiguous routing params, and wrong scratch socket dir as sandbox_denied', async () => {
    const { config } = makeDefaultConfig();
    const scratchDir = makeTempDir('go-g4-bind-');

    // TCP port mismatch: handle reports 55432, DSN routes to 55333.
    const mismatchTracker: { probed?: number; tornDown?: number } = {};
    const runnerTracker: { calls?: number } = {};
    const mismatchRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({
        ...mismatchTracker,
        endpointOverride: () => ({ kind: 'tcp', host: '127.0.0.1', port: 55432 }),
        dsnOverride: () => 'postgres://postgres@127.0.0.1:55333/g4_test?sslmode=disable',
      }),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(mismatchRes.overall.result.outcome).toBe('unavailable');
    expect(mismatchRes.overall.result.reason).toBe('sandbox_denied');
    expect(mismatchRes.diagnosticCode).toBe('sandbox_denied');
    expect(runnerTracker.calls ?? 0).toBe(0);
    expect(mismatchRes.fixtureCleanedUp).toBe(true);

    // Duplicate / conflicting routing query parameters rejected.
    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: '127.0.0.1', port: 55432 },
        'postgres://postgres@127.0.0.1:55432/test?host=127.0.0.1&host=127.0.0.1',
        scratchDir,
      ).ok,
    ).toBe(false);
    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: '127.0.0.1', port: 55432 },
        'postgres://postgres@127.0.0.1:55432/test?port=55333',
        scratchDir,
      ).ok,
    ).toBe(false);
    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: '127.0.0.1', port: 55432 },
        'postgres://postgres@127.0.0.1:55432/test?service=prod',
        scratchDir,
      ).ok,
    ).toBe(false);
    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'tcp', host: '127.0.0.1', port: 55432 },
        'postgres://postgres@127.0.0.1:55432/test?passfile=/root/.pgpass',
        scratchDir,
      ).ok,
    ).toBe(false);

    // Unix socket DSN must match the exact canonical socket dir, not just any subdir in scratchDir.
    const sockA = join(scratchDir, 'pg-a');
    const sockB = join(scratchDir, 'pg-b');
    mkdirSync(sockA, { recursive: true });
    mkdirSync(sockB, { recursive: true });
    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'unix_socket', socketDir: sockA, port: 55432 },
        `postgres:///g4_test?host=${sockB}&port=55432`,
        scratchDir,
      ).ok,
    ).toBe(false);
    expect(
      validateEphemeralPostgresEndpoint(
        { kind: 'unix_socket', socketDir: sockA, port: 55432 },
        `postgres:///g4_test?host=${sockA}&port=55432`,
        scratchDir,
      ).ok,
    ).toBe(true);
  });

  it('rejects contradictory start, unknown probe version, and failing teardown exit or timeout', async () => {
    const { config } = makeDefaultConfig();
    const runnerTracker: { calls?: number } = {};

    // 1. start status='started' with timedOut=true and exitCode=null must fail closed before probe/shard.
    let probedCount = 0;
    let tornDownCount = 0;
    const badStartFixture: EphemeralPostgresFixtureAdapter = {
      adapterRef: 'ephemeral-pg-fixture',
      async start() {
        return {
          status: 'started',
          exitCode: null,
          timedOut: true,
          handle: {
            fixtureId: 'pg-contradictory',
            endpoint: { kind: 'tcp', host: '127.0.0.1', port: 55432 },
            dsn: 'postgres://postgres@127.0.0.1:55432/g4_test?sslmode=disable',
            detectedVersion: '17.6',
            ready: true,
          },
        };
      },
      async probeReadiness() {
        probedCount += 1;
        return { version: '17.6', ready: true, exitCode: 0 };
      },
      async teardown() {
        tornDownCount += 1;
        return { cleanedUp: true, exitCode: 0 };
      },
    };
    const badStartRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: badStartFixture,
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(badStartRes.overall.result.outcome).toBe('unavailable');
    expect(badStartRes.overall.result.reason).toBe('execution_timed_out');
    expect(probedCount).toBe(0);
    expect(runnerTracker.calls ?? 0).toBe(0);
    expect(tornDownCount).toBe(1);

    // 2. probe version='unknown' must NOT fall back to stale handle.detectedVersion='17.6'.
    const unknownProbeFixture: EphemeralPostgresFixtureAdapter = {
      ...makeHealthyFixture(),
      async probeReadiness() {
        return { version: 'unknown', ready: true, exitCode: 0 };
      },
    };
    const unknownProbeRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: unknownProbeFixture,
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(unknownProbeRes.overall.result.outcome).toBe('unavailable');
    expect(unknownProbeRes.diagnosticCode).toBe('postgres_version_mismatch');
    expect(runnerTracker.calls ?? 0).toBe(0);

    // 3. teardown cleanedUp=true with exitCode=1 and timedOut=true must fail closed with cleanupFailed=true.
    const badTeardownFixture: EphemeralPostgresFixtureAdapter = {
      ...makeHealthyFixture(),
      async teardown() {
        return { cleanedUp: true, exitCode: 1, timedOut: true };
      },
    };
    const badTeardownRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: badTeardownFixture,
      migrationRunner: makePassingRunner(),
    });
    expect(badTeardownRes.overall.result.outcome).toBe('unavailable');
    expect(badTeardownRes.overall.classification.isTrustedPass).toBe(false);
    expect(badTeardownRes.fixtureCleanedUp).toBe(false);
    expect(badTeardownRes.cleanupFailed).toBe(true);
    expect(
      badTeardownRes.overall.evidence.toolExits.find((e) => e.tool === 'postgres:teardown')
        ?.exitCode,
    ).toBe(1);
    expect(
      badTeardownRes.overall.evidence.toolExits.find((e) => e.tool === 'postgres:teardown')
        ?.timedOut,
    ).toBe(true);
  });

  it('rejects unpaired inventories, contradictory failure fields, and retains invalid report on missing exit', async () => {
    const { config } = makeDefaultConfig();

    const controlRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: makePassingRunner(),
    });
    expect(controlRes.overall.result.outcome).toBe('pass');

    // 1. Dropping appliedInventory while keeping expectedInventory must fail closed with distinct digest.
    const unpairedRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
            },
          };
        },
      },
    });
    expect(unpairedRes.overall.result.outcome).toBe('assertion_failure');
    expect(unpairedRes.diagnosticCode).toBe('migration_inventory_mismatch');
    expect(unpairedRes.observationDigest).not.toBe(controlRes.observationDigest);

    // 2. Adding failedMigration while valid=true must fail closed with distinct digest.
    const failedFieldRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '002_index.sql'],
              failedMigration: '002_index.sql',
            },
          };
        },
      },
    });
    expect(failedFieldRes.overall.result.outcome).toBe('assertion_failure');
    expect(failedFieldRes.diagnosticCode).toBe('migration_validation_failed');
    expect(failedFieldRes.observationDigest).not.toBe(controlRes.observationDigest);

    // 3. Missing exit (exitCode=null, signal=null) + explicitly invalid report retains product failure
    // without inventing a go:migration-shard tool exit.
    const missingExitInvalidRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: null,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: 'SQL syntax error\n',
            validation: {
              valid: false,
              expectedCount: 2,
              appliedCount: 1,
              failedMigration: '002_index.sql',
              reason: 'assertion_failed',
            },
          };
        },
      },
    });
    expect(missingExitInvalidRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(missingExitInvalidRes.overall.result.outcome).not.toBe('pass');
    expect(
      missingExitInvalidRes.overall.evidence.toolExits.find((e) => e.tool === 'go:migration-shard'),
    ).toBeUndefined();
  });

  it('enforces monotonic deadline, combined output byte limit, and structured error handling on thrown runner', async () => {
    const { config } = makeDefaultConfig();

    // 1. 60ms delayed runner with options.timeoutMs=10 must time out and fail closed.
    const slowRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      timeoutMs: 10,
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: { valid: true, expectedCount: 2, appliedCount: 2 },
          };
        },
      },
    });
    expect(slowRes.overall.result.outcome).toBe('unavailable');
    expect(slowRes.overall.result.reason).toBe('execution_timed_out');
    expect(slowRes.overall.classification.isTrustedPass).toBe(false);

    // 2. 70000 stdout bytes with outputTruncated=false under 65536 limit fails closed as output_truncated.
    const oversizedRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'x'.repeat(70_000),
            stderr: '',
            validation: { valid: true, expectedCount: 2, appliedCount: 2 },
          };
        },
      },
    });
    expect(oversizedRes.overall.result.outcome).toBe('unknown');
    expect(oversizedRes.overall.result.reason).toBe('missing_evidence');
    expect(oversizedRes.diagnosticCode).toBe('output_truncated');

    // 3. Thrown runShard Error produces structured A2 result (does not escape) and still tears down.
    const thrownTracker: { tornDown?: number } = {};
    const thrownRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(thrownTracker),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          throw new Error('adapter failed');
        },
      },
    });
    expect(thrownRes.overall.result.outcome).toBe('unavailable');
    expect(thrownRes.overall.classification.isTrustedPass).toBe(false);
    expect(thrownRes.fixtureCleanedUp).toBe(true);
    expect(thrownRes.scratchCleanedUp).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), thrownRes.overall.result)).toBe(
      true,
    );
  });

  it('rejects non-boolean validation.valid and handles null failedMigration as structured nonpass', async () => {
    const { config } = makeDefaultConfig();

    const stringFalseRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: {
              valid: 'false' as unknown as boolean,
              expectedCount: 2,
              appliedCount: 2,
            },
          };
        },
      },
    });
    expect(stringFalseRes.overall.result.outcome).not.toBe('pass');
    expect(stringFalseRes.overall.classification.isTrustedPass).toBe(false);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), stringFalseRes.overall.result),
    ).toBe(true);

    const nullFailedMigRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              failedMigration: null as unknown as string,
            },
          };
        },
      },
    });
    expect(nullFailedMigRes.overall.result.outcome).not.toBe('pass');
    expect(nullFailedMigRes.overall.classification.isTrustedPass).toBe(false);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), nullFailedMigRes.overall.result),
    ).toBe(true);

    const badReasonRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 1,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: 'fail\n',
            validation: {
              valid: false,
              expectedCount: 2,
              appliedCount: 1,
              reason: 'bogus_reason' as unknown as 'assertion_failed',
            },
          };
        },
      },
    });
    expect(badReasonRes.overall.result.outcome).toBe('assertion_failure');
    expect(badReasonRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(conforms(sharedDefinition('VerificationCheckResult'), badReasonRes.overall.result)).toBe(
      true,
    );
  });

  it('rejects contradictory or freeform probeReadiness PostgreSQL version strings before shard execution', async () => {
    const { config } = makeDefaultConfig();
    const runnerTracker: { calls?: number } = {};

    const contradictoryRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        ...makeHealthyFixture(),
        async probeReadiness() {
          return {
            version: 'expected 17.6; running 16.4',
            ready: true,
            exitCode: 0,
          };
        },
      },
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });
    expect(contradictoryRes.overall.result.outcome).toBe('unavailable');
    expect(contradictoryRes.diagnosticCode).toBe('postgres_version_mismatch');
    expect(runnerTracker.calls ?? 0).toBe(0);

    const bannerOkRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        ...makeHealthyFixture(),
        async probeReadiness() {
          return {
            version: 'postgres (PostgreSQL) 17.6 (Debian 17.6-1.pgdg120+1)',
            ready: true,
            exitCode: 0,
          };
        },
      },
      migrationRunner: makePassingRunner('go-migration-shard-runner'),
    });
    expect(bannerOkRes.overall.result.outcome).toBe('pass');
    expect(bannerOkRes.detectedPostgresVersion).toBe('17.6');
  });

  it('enforces monotonic elapsed deadline on synchronous Atomics.wait overrun during runShard and teardown', async () => {
    const { config } = makeDefaultConfig();
    const sleepSync = (ms: number): void => {
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, ms);
    };

    const syncShardRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      timeoutMs: 40,
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          sleepSync(85);
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: { valid: true, expectedCount: 2, appliedCount: 2 },
          };
        },
      },
    });
    expect(syncShardRes.overall.result.outcome).toBe('unavailable');
    expect(syncShardRes.overall.result.reason).toBe('execution_timed_out');
    expect(syncShardRes.overall.classification.isTrustedPass).toBe(false);

    const syncTeardownRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      timeoutMs: 40,
      fixtureAdapter: {
        ...makeHealthyFixture(),
        async teardown() {
          sleepSync(85);
          return { cleanedUp: true, exitCode: 0 };
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(syncTeardownRes.fixtureCleanedUp).toBe(false);
    expect(syncTeardownRes.cleanupFailed).toBe(true);
    expect(syncTeardownRes.overall.classification.isTrustedPass).toBe(false);
  });

  it('marks unconfirmed start cleanup failed and tears down late returned handle exactly once', async () => {
    const { config } = makeDefaultConfig();
    let teardownCalls = 0;
    let sawAborted = false;
    const runnerTracker: { calls?: number } = {};

    const lateStartRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      timeoutMs: 30,
      fixtureAdapter: {
        adapterRef: 'ephemeral-pg-fixture',
        async start(ctx) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          sawAborted = ctx.signal?.aborted === true;
          return {
            status: 'started',
            exitCode: 0,
            handle: {
              fixtureId: 'pg-late-1',
              endpoint: { kind: 'tcp', host: '127.0.0.1', port: 55432 },
              dsn: 'postgres://postgres@127.0.0.1:55432/g4_test?sslmode=disable',
              detectedVersion: '17.6',
              ready: true,
            },
          };
        },
        async probeReadiness() {
          return { version: '17.6', ready: true, exitCode: 0 };
        },
        async teardown() {
          teardownCalls += 1;
          return { cleanedUp: true, exitCode: 0 };
        },
      },
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });

    expect(sawAborted).toBe(false);
    expect(lateStartRes.fixtureCleanedUp).toBe(false);
    expect(lateStartRes.cleanupFailed).toBe(true);
    expect(lateStartRes.overall.result.outcome).toBe('unavailable');
    expect(runnerTracker.calls ?? 0).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(sawAborted).toBe(true);
    expect(teardownCalls).toBe(1);
  });

  it('reuses approved Go env/cache policy for migration shard while keeping fixture env separate', async () => {
    const { config } = makeDefaultConfig();
    const fixtureTracker: { lastEnv?: Readonly<Record<string, string>> } = {};
    const runnerTracker: { lastEnv?: Readonly<Record<string, string>> } = {};

    const res = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(fixtureTracker),
      migrationRunner: makePassingRunner('go-migration-shard-runner', runnerTracker),
    });

    expect(res.overall.result.outcome).toBe('pass');
    // Go-backed migration shard env enforces GOENV=off, GOWORK=off, GOCACHE unset in trusted_shared_unset,
    // and an explicit XDG_CACHE_HOME outside the disposable HOME.
    expect(runnerTracker.lastEnv?.GOENV).toBe('off');
    expect(runnerTracker.lastEnv?.GOWORK).toBe('off');
    expect(runnerTracker.lastEnv?.GOCACHE).toBeUndefined();
    expect(runnerTracker.lastEnv?.XDG_CACHE_HOME).toBeTruthy();
    expect(runnerTracker.lastEnv?.XDG_CACHE_HOME).not.toBe(runnerTracker.lastEnv?.HOME);
    expect(runnerTracker.lastEnv?.GOTOOLCHAIN).toBe('local');
    expect(runnerTracker.lastEnv?.GOPROXY).toBe('off');
    expect(runnerTracker.lastEnv?.GOSUMDB).toBe('off');
    // No-Go fixture env stays separate without Go workspace/cache pins.
    expect(fixtureTracker.lastEnv?.GOWORK).toBeUndefined();
    expect(fixtureTracker.lastEnv?.XDG_CACHE_HOME).toBeUndefined();
  });

  it('rejects non-boolean reaped string and malformed phase settlements as structured nonpasses with teardown', async () => {
    const { config } = makeDefaultConfig();

    // 1. reaped as truthy string "false" must NOT yield trusted pass.
    const stringReapedTracker: { tornDown?: number } = {};
    const stringReapedRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(stringReapedTracker),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: 'false' as unknown as boolean,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '002_index.sql'],
            },
          };
        },
      },
    });
    expect(stringReapedRes.overall.result.outcome).not.toBe('pass');
    expect(stringReapedRes.overall.classification.isTrustedPass).toBe(false);
    expect(stringReapedRes.fixtureCleanedUp).toBe(true);
    expect(stringReapedTracker.tornDown).toBe(1);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), stringReapedRes.overall.result),
    ).toBe(true);

    // 2. reaped="false" with observed numeric nonzero exit retains product failure.
    const stringReapedFailTracker: { tornDown?: number } = {};
    const stringReapedFailRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(stringReapedFailTracker),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 1,
            signal: null,
            timedOut: false,
            reaped: 'false' as unknown as boolean,
            outputTruncated: false,
            stdout: '',
            stderr: 'migration failed\n',
            validation: {
              valid: false,
              expectedCount: 2,
              appliedCount: 1,
              failedMigration: '002_index.sql',
              reason: 'assertion_failed',
            },
          };
        },
      },
    });
    expect(stringReapedFailRes.overall.result.outcome).not.toBe('pass');
    expect(stringReapedFailRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(stringReapedFailRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(stringReapedFailTracker.tornDown).toBe(1);

    // 3. Non-object runShard settlement fails closed without throwing and still tears down.
    const nullRunTracker: { tornDown?: number } = {};
    const nullRunRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(nullRunTracker),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return null as unknown as Awaited<ReturnType<MigrationShardRunnerAdapter['runShard']>>;
        },
      },
    });
    expect(nullRunRes.overall.result.outcome).not.toBe('pass');
    expect(nullRunRes.overall.classification.isTrustedPass).toBe(false);
    expect(nullRunTracker.tornDown).toBe(1);
    expect(conforms(sharedDefinition('VerificationCheckResult'), nullRunRes.overall.result)).toBe(
      true,
    );

    // 4. Malformed teardown settlement (cleanedUp as truthy string) fails closed with cleanupFailed=true.
    const badTeardownRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        ...makeHealthyFixture(),
        async teardown() {
          return {
            cleanedUp: 'true' as unknown as boolean,
            exitCode: 0,
          };
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(badTeardownRes.overall.result.outcome).toBe('unavailable');
    expect(badTeardownRes.overall.classification.isTrustedPass).toBe(false);
    expect(badTeardownRes.fixtureCleanedUp).toBe(false);
    expect(badTeardownRes.cleanupFailed).toBe(true);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), badTeardownRes.overall.result),
    ).toBe(true);

    // 5. Malformed start and probeReadiness settlements fail closed without throwing.
    const nullStartRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        ...makeHealthyFixture(),
        async start() {
          return null as unknown as Awaited<ReturnType<EphemeralPostgresFixtureAdapter['start']>>;
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(nullStartRes.overall.result.outcome).not.toBe('pass');
    expect(nullStartRes.overall.classification.isTrustedPass).toBe(false);
    expect(conforms(sharedDefinition('VerificationCheckResult'), nullStartRes.overall.result)).toBe(
      true,
    );

    const badProbeTracker: { tornDown?: number } = {};
    const badProbeRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        ...makeHealthyFixture(badProbeTracker),
        async probeReadiness() {
          return {
            version: '17.6',
            ready: 'true' as unknown as boolean,
            exitCode: 0,
          };
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(badProbeRes.overall.result.outcome).not.toBe('pass');
    expect(badProbeRes.overall.classification.isTrustedPass).toBe(false);
    expect(badProbeTracker.tornDown).toBe(1);
    expect(conforms(sharedDefinition('VerificationCheckResult'), badProbeRes.overall.result)).toBe(
      true,
    );
  });

  it('retains contradictory inventory and count mismatches when runShard times out while keeping clean timeout retryable', async () => {
    const { config } = makeDefaultConfig();

    // 1. Contradictory appliedInventory + timedOut=true (exitCode=0) stays non-retryable mixed failure.
    const invMismatchExit0Res = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '003_wrong.sql'],
            },
          };
        },
      },
    });
    expect(invMismatchExit0Res.overall.result.outcome).toBe('unknown');
    expect(invMismatchExit0Res.overall.result.reason).toBe('mixed_observations');
    expect(invMismatchExit0Res.overall.classification.isRetainedProductFailure).toBe(true);
    expect(invMismatchExit0Res.overall.classification.isRetryableUnavailable).toBe(false);

    // 2. Contradictory appliedInventory + timedOut=true (exitCode=null) stays non-retryable mixed failure.
    const invMismatchExitNullRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: null,
            signal: null,
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '003_wrong.sql'],
            },
          };
        },
      },
    });
    expect(invMismatchExitNullRes.overall.result.outcome).toBe('unknown');
    expect(invMismatchExitNullRes.overall.result.reason).toBe('mixed_observations');
    expect(invMismatchExitNullRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(invMismatchExitNullRes.overall.classification.isRetryableUnavailable).toBe(false);

    // 3. appliedCount=1 vs expected 2 + timedOut=true stays non-retryable mixed failure.
    const countMismatchTimeoutRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 1,
            },
          };
        },
      },
    });
    expect(countMismatchTimeoutRes.overall.result.outcome).toBe('unknown');
    expect(countMismatchTimeoutRes.overall.result.reason).toBe('mixed_observations');
    expect(countMismatchTimeoutRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(countMismatchTimeoutRes.overall.classification.isRetryableUnavailable).toBe(false);

    // 4. Clean timeout control with matching report remains retryable unavailable.
    const cleanMatchTimeoutRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
            validation: {
              valid: true,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '002_index.sql'],
            },
          };
        },
      },
    });
    expect(cleanMatchTimeoutRes.overall.result.outcome).toBe('unavailable');
    expect(cleanMatchTimeoutRes.overall.result.reason).toBe('execution_timed_out');
    expect(cleanMatchTimeoutRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(cleanMatchTimeoutRes.overall.classification.isRetryableUnavailable).toBe(true);

    // 5. Clean timeout control with no report remains retryable unavailable.
    const cleanNoReportTimeoutRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: null,
            signal: null,
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
          };
        },
      },
    });
    expect(cleanNoReportTimeoutRes.overall.result.outcome).toBe('unavailable');
    expect(cleanNoReportTimeoutRes.overall.result.reason).toBe('execution_timed_out');
    expect(cleanNoReportTimeoutRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(cleanNoReportTimeoutRes.overall.classification.isRetryableUnavailable).toBe(true);
  });

  it('classifies signal-only interruption without report as unavailable execution_interrupted, not product failure', async () => {
    const { config } = makeDefaultConfig();

    const sigRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: null,
            signal: 'SIGTERM',
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
          };
        },
      },
    });
    expect(sigRes.overall.result.outcome).toBe('unavailable');
    expect(sigRes.overall.result.reason).toBe('execution_interrupted');
    expect(sigRes.diagnosticCode).toBe('execution_interrupted');
    expect(sigRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(sigRes.overall.classification.isTrustedPass).toBe(false);
    expect(conforms(sharedDefinition('VerificationCheckResult'), sigRes.overall.result)).toBe(true);
  });
  it('separates safe teardown identity from execution-valid handle metadata and marks unidentifiable startup cleanup failed', async () => {
    const { config } = makeDefaultConfig();

    // 1. Valid fixtureId with dsn=null: 0 probe/shard calls, bounded once-only teardown, cleanedUp=true when confirmed.
    let badDsnProbeCalls = 0;
    let badDsnTeardownCalls = 0;
    const badDsnRunner: { calls?: number } = {};
    const badDsnRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        adapterRef: 'ephemeral-pg-fixture',
        async start() {
          return {
            status: 'started',
            exitCode: 0,
            handle: {
              fixtureId: 'pg-bad-dsn',
              endpoint: { kind: 'tcp', host: '127.0.0.1', port: 55432 },
              dsn: null as unknown as string,
            },
          };
        },
        async probeReadiness() {
          badDsnProbeCalls += 1;
          return { version: '17.6', ready: true, exitCode: 0 };
        },
        async teardown() {
          badDsnTeardownCalls += 1;
          return { cleanedUp: true, exitCode: 0 };
        },
      },
      migrationRunner: makePassingRunner('go-migration-shard-runner', badDsnRunner),
    });
    expect(badDsnProbeCalls).toBe(0);
    expect(badDsnRunner.calls ?? 0).toBe(0);
    expect(badDsnTeardownCalls).toBe(1);
    expect(badDsnRes.fixtureCleanedUp).toBe(true);
    expect(badDsnRes.cleanupFailed).toBe(false);
    expect(badDsnRes.overall.result.outcome).toBe('unknown');
    expect(badDsnRes.overall.classification.isTrustedPass).toBe(false);

    // 2. Valid fixtureId with endpoint=null and failing teardown: teardown runs once and cleanupFailed=true.
    let badEndpointTeardownCalls = 0;
    const badEndpointRunner: { calls?: number } = {};
    const badEndpointRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        adapterRef: 'ephemeral-pg-fixture',
        async start() {
          return {
            status: 'started',
            exitCode: 0,
            handle: {
              fixtureId: 'pg-bad-endpoint',
              endpoint: null as unknown as EphemeralPostgresFixtureHandle['endpoint'],
              dsn: 'postgres://postgres@127.0.0.1:55432/g4_test?sslmode=disable',
            },
          };
        },
        async probeReadiness() {
          return { version: '17.6', ready: true, exitCode: 0 };
        },
        async teardown() {
          badEndpointTeardownCalls += 1;
          return { cleanedUp: false, exitCode: 1 };
        },
      },
      migrationRunner: makePassingRunner('go-migration-shard-runner', badEndpointRunner),
    });
    expect(badEndpointRunner.calls ?? 0).toBe(0);
    expect(badEndpointTeardownCalls).toBe(1);
    expect(badEndpointRes.fixtureCleanedUp).toBe(false);
    expect(badEndpointRes.cleanupFailed).toBe(true);

    // 3. null startup settlement reports fixtureCleanedUp=false and cleanupFailed=true.
    let nullStartTeardownCalls = 0;
    const nullStartRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        adapterRef: 'ephemeral-pg-fixture',
        async start() {
          return null as unknown as Awaited<ReturnType<EphemeralPostgresFixtureAdapter['start']>>;
        },
        async probeReadiness() {
          return { version: '17.6', ready: true, exitCode: 0 };
        },
        async teardown() {
          nullStartTeardownCalls += 1;
          return { cleanedUp: true, exitCode: 0 };
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(nullStartTeardownCalls).toBe(0);
    expect(nullStartRes.fixtureCleanedUp).toBe(false);
    expect(nullStartRes.cleanupFailed).toBe(true);

    // 4. Unsafe fixtureId on started handle skips teardown and reports cleanupFailed=true.
    let unsafeIdTeardownCalls = 0;
    const unsafeIdRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: {
        adapterRef: 'ephemeral-pg-fixture',
        async start() {
          return {
            status: 'started',
            exitCode: 0,
            handle: {
              fixtureId: 'bad\nid',
              endpoint: { kind: 'tcp', host: '127.0.0.1', port: 55432 },
              dsn: 'postgres://postgres@127.0.0.1:55432/g4_test?sslmode=disable',
            },
          };
        },
        async probeReadiness() {
          return { version: '17.6', ready: true, exitCode: 0 };
        },
        async teardown() {
          unsafeIdTeardownCalls += 1;
          return { cleanedUp: true, exitCode: 0 };
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(unsafeIdTeardownCalls).toBe(0);
    expect(unsafeIdRes.fixtureCleanedUp).toBe(false);
    expect(unsafeIdRes.cleanupFailed).toBe(true);

    // 5. Late start returning valid fixtureId with dsn=null marks cleanup failed immediately and tears down once.
    let lateBadDsnTeardownCalls = 0;
    const lateBadDsnRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      timeoutMs: 30,
      fixtureAdapter: {
        adapterRef: 'ephemeral-pg-fixture',
        async start() {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return {
            status: 'started',
            exitCode: 0,
            handle: {
              fixtureId: 'pg-late-bad-dsn',
              endpoint: null as unknown as EphemeralPostgresFixtureHandle['endpoint'],
              dsn: null as unknown as string,
            },
          };
        },
        async probeReadiness() {
          return { version: '17.6', ready: true, exitCode: 0 };
        },
        async teardown() {
          lateBadDsnTeardownCalls += 1;
          return { cleanedUp: true, exitCode: 0 };
        },
      },
      migrationRunner: makePassingRunner(),
    });
    expect(lateBadDsnRes.fixtureCleanedUp).toBe(false);
    expect(lateBadDsnRes.cleanupFailed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(lateBadDsnTeardownCalls).toBe(1);

    // 6. Known no-resource control (status='unavailable' without handle) preserves fixtureCleanedUp=true, cleanupFailed=false.
    const noResourceRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture({ startStatus: 'unavailable' }),
      migrationRunner: makePassingRunner(),
    });
    expect(noResourceRes.overall.result.outcome).toBe('unavailable');
    expect(noResourceRes.fixtureCleanedUp).toBe(true);
    expect(noResourceRes.cleanupFailed).toBe(false);
  });

  it('never credits passedCount on invalid, failed, or incomplete validation reports while preserving appliedMigrationCount', async () => {
    const { config } = makeDefaultConfig();

    // 1. validation.valid='false' + timedOut=true, exitCode=null
    const timedOutBadValidRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: null,
            signal: null,
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: '',
            validation: {
              valid: 'false' as unknown as boolean,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '002_index.sql'],
            },
          };
        },
      },
    });
    expect(timedOutBadValidRes.overall.result.outcome).toBe('unknown');
    expect(timedOutBadValidRes.overall.result.reason).toBe('mixed_observations');
    expect(timedOutBadValidRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(timedOutBadValidRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(timedOutBadValidRes.overall.evidence.counts.passed).toBe(0);
    expect(timedOutBadValidRes.overall.evidence.counts.failed).toBeGreaterThanOrEqual(1);
    expect(timedOutBadValidRes.appliedMigrationCount).toBe(2);

    // 2. validation.valid='false' + reaped='false'
    const badReapedBadValidRes = await runGoMigrationCheck(makeCheckInput(config), config, {
      fixtureAdapter: makeHealthyFixture(),
      migrationRunner: {
        adapterRef: 'go-migration-shard-runner',
        async runShard() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: 'false' as unknown as boolean,
            outputTruncated: false,
            stdout: '',
            stderr: '',
            validation: {
              valid: 'false' as unknown as boolean,
              expectedCount: 2,
              appliedCount: 2,
              expectedInventory: ['001_init.sql', '002_index.sql'],
              appliedInventory: ['001_init.sql', '002_index.sql'],
            },
          };
        },
      },
    });
    expect(badReapedBadValidRes.overall.result.outcome).toBe('unknown');
    expect(badReapedBadValidRes.overall.result.reason).toBe('mixed_observations');
    expect(badReapedBadValidRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(badReapedBadValidRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(badReapedBadValidRes.overall.evidence.counts.passed).toBe(0);
    expect(badReapedBadValidRes.overall.evidence.counts.failed).toBeGreaterThanOrEqual(1);
    expect(badReapedBadValidRes.appliedMigrationCount).toBe(2);
  });
});

describe.skipIf(!REAL_SMOKE)('g4-migrations real PostgreSQL 17.6 prerequisite check', () => {
  it('explicitly reports PostgreSQL 17.6 prerequisite status without faking pass when absent', () => {
    const prereqs = checkRealPostgres176Prerequisites();
    expect(typeof prereqs.available).toBe('boolean');
    expect(Array.isArray(prereqs.missing)).toBe(true);
    if (!prereqs.available) {
      expect(prereqs.missing.length).toBeGreaterThan(0);
      expect(prereqs.reason).toBeTruthy();
    } else {
      expect(prereqs.detectedVersion).toBe('17.6');
      expect(prereqs.postgresPath).toBeTruthy();
      expect(prereqs.initdbPath).toBeTruthy();
    }
  });
});
