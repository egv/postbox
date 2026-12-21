import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { sharedDefinition } from '../../../src/contracts/shared';
import { conforms } from '../../../src/contracts/validation';
import type { VerificationCheckInput } from '../../../src/domain/shared';
import {
  DEFAULT_GO_G5_CORE_CHECK_ID,
  DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID,
  DEFAULT_GO_G5_SELECTED_CHECK_ID,
  createGoBusinessProfile,
  createGoBusinessProfileFromConfig,
  runGoBusinessCheck,
  type BusinessInventoryAdapter,
  type BusinessShardInventoryEntry,
  type BusinessShardRunResult,
  type BusinessShardRunnerAdapter,
  type GoBusinessConfig,
  type GoBusinessExecutionMode,
} from '../../../verification-packs/go/g5-business';
import { defaultGoScratchFs, type GoScratchFs } from '../../../verification-packs/go/go-exec';
import { computeGoModuleDigests } from '../../../verification-packs/go/policy';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSyntheticRepo(repoRoot: string): string {
  mkdirSync(repoRoot, { recursive: true });
  writeFileSync(join(repoRoot, 'go.mod'), 'module example.test/bizdemo\n\ngo 1.22\n');
  writeFileSync(
    join(repoRoot, 'service.go'),
    'package bizdemo\n\nfunc Hello() string { return "ok" }\n',
  );
  return repoRoot;
}

function makeDefaultConfig(overrides?: {
  readonly repoRoot?: string;
  readonly scratchBaseDir?: string;
  readonly mode?: GoBusinessExecutionMode;
  readonly checkId?: string;
  readonly fullMatrixCheckId?: string;
  readonly coreShards?: readonly string[];
  readonly selectedShards?: readonly string[];
  readonly approvedSkipIds?: readonly string[];
  readonly inventoryRef?: string;
  readonly runnerRef?: string;
}): {
  readonly repoRoot: string;
  readonly scratchBaseDir: string;
  readonly config: GoBusinessConfig;
} {
  const repoRoot = overrides?.repoRoot ?? makeTempDir('go-g5-repo-');
  const scratchBaseDir = overrides?.scratchBaseDir ?? makeTempDir('go-g5-scratch-');
  createSyntheticRepo(repoRoot);
  const goMod = readFileSync(join(repoRoot, 'go.mod'), 'utf8');
  const mode = overrides?.mode ?? 'core';
  return {
    repoRoot,
    scratchBaseDir,
    config: {
      repoRoot,
      checkoutRoots: [repoRoot],
      scratchBaseDir,
      mode,
      ...(overrides?.checkId !== undefined ? { checkId: overrides.checkId } : {}),
      ...(overrides?.fullMatrixCheckId !== undefined
        ? { fullMatrixCheckId: overrides.fullMatrixCheckId }
        : {}),
      ...(overrides?.coreShards !== undefined ? { coreShards: overrides.coreShards } : {}),
      ...(overrides?.selectedShards !== undefined
        ? { selectedShards: overrides.selectedShards }
        : {}),
      approvedSkipIds: overrides?.approvedSkipIds ?? [],
      inventoryRef: overrides?.inventoryRef ?? 'go-business-inventory',
      runnerRef: overrides?.runnerRef ?? 'go-business-runner',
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
  config: GoBusinessConfig,
  overrides?: Record<string, unknown>,
): VerificationCheckInput {
  const manifest = createGoBusinessProfileFromConfig(config);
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
      scopeId: 'scope-g5-synthetic',
      runId: 'run-g5-synthetic',
      taskId: 'task-g5-synthetic',
      workAttempt: 0,
      originalProducerMemberId: 'member-g5-synthetic',
      originalProducerUserId: 'user-g5-synthetic',
      baseSha: 'a'.repeat(40),
      commitSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      sourceDigest: 'e'.repeat(64),
    },
    ...overrides,
  } as VerificationCheckInput;
}

const DEFAULT_INVENTORY_SHARDS: readonly BusinessShardInventoryEntry[] = [
  {
    shardId: 'core-orders',
    isCore: true,
    expectedScenarios: ['orders.create', 'orders.cancel'],
  },
  {
    shardId: 'core-billing',
    isCore: true,
    expectedScenarios: ['billing.charge', 'billing.refund'],
  },
  {
    shardId: 'ext-analytics',
    isCore: false,
    expectedScenarios: ['analytics.rollup'],
  },
];

function makeInventoryAdapter(opts?: {
  readonly inventoryRef?: string;
  readonly shards?: readonly BusinessShardInventoryEntry[];
  readonly exitCode?: number | null;
  readonly unavailable?: boolean;
  readonly unavailableReason?: 'runtime_unavailable' | 'fixture_unavailable' | 'sandbox_denied';
  readonly errorCode?: string;
  readonly onEnv?: (env: Readonly<Record<string, string>>) => void;
}): BusinessInventoryAdapter {
  return {
    inventoryRef: opts?.inventoryRef ?? 'go-business-inventory',
    async listInventory(ctx) {
      opts?.onEnv?.(ctx.env);
      if (opts?.unavailable) {
        return {
          status: 'unavailable',
          reason: opts.unavailableReason ?? 'runtime_unavailable',
          ...(opts.errorCode !== undefined ? { errorCode: opts.errorCode } : {}),
          message: 'business inventory tool unavailable',
        };
      }
      return {
        status: 'ok',
        exitCode: opts?.exitCode ?? 0,
        signal: null,
        timedOut: false,
        reaped: true,
        outputTruncated: false,
        shards: opts?.shards ?? DEFAULT_INVENTORY_SHARDS,
        fixtureVersions: { businessSuite: '1.2.0' },
        stdout: 'ok\n',
        stderr: '',
      };
    },
  };
}

function makeShardRunner(opts?: {
  readonly runnerRef?: string;
  readonly executedShards?: string[];
  readonly onRun?: (
    shardId: string,
    expectedScenarios: readonly string[],
    env: Readonly<Record<string, string>>,
  ) => Promise<BusinessShardRunResult> | BusinessShardRunResult;
}): BusinessShardRunnerAdapter {
  return {
    runnerRef: opts?.runnerRef ?? 'go-business-runner',
    async runShard(ctx) {
      opts?.executedShards?.push(ctx.shardId);
      if (opts?.onRun) {
        return opts.onRun(ctx.shardId, ctx.expectedScenarios, ctx.env);
      }
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        reaped: true,
        outputTruncated: false,
        stdout: 'ok\n',
        stderr: '',
        scenarios: ctx.expectedScenarios.map((id) => ({ id, status: 'passed' as const })),
        report: { valid: true },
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

describe('g5-business', () => {
  it('absent shard, missing scenarios, or unapproved skips cannot be green', async () => {
    // 1. Absent requested shard fails closed without running missing shard.
    const absentCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders', 'ghost-shard'],
    }).config;
    const absentExecuted: string[] = [];
    const absentRes = await runGoBusinessCheck(makeCheckInput(absentCfg), absentCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({ executedShards: absentExecuted }),
    });
    expect(absentRes.overall.result.outcome).toBe('assertion_failure');
    expect(absentRes.overall.result.reason).toBe('contract_or_output_mismatch');
    expect(absentRes.overall.classification.isTrustedPass).toBe(false);
    expect(absentRes.diagnosticCode).toBe('absent_shard');
    expect(absentRes.missingShards).toEqual(['ghost-shard']);
    expect(absentExecuted).toEqual([]);
    expect(conforms(sharedDefinition('VerificationCheckResult'), absentRes.overall.result)).toBe(
      true,
    );

    // 2. Missing expected scenario cannot be green.
    const missingCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;
    const missingRes = await runGoBusinessCheck(makeCheckInput(missingCfg), missingCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [{ id: 'orders.create', status: 'passed' }],
          report: { valid: true },
        }),
      }),
    });
    expect(missingRes.overall.result.outcome).toBe('assertion_failure');
    expect(missingRes.overall.result.reason).toBe('contract_or_output_mismatch');
    expect(missingRes.diagnosticCode).toBe('missing_scenario');
    expect(missingRes.missingScenarios).toEqual(['core-orders:orders.cancel']);

    // 3. Unapproved skip cannot be green.
    const skipCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
      approvedSkipIds: [],
    }).config;
    const skipRes = await runGoBusinessCheck(makeCheckInput(skipCfg), skipCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [
            { id: 'orders.create', status: 'passed' },
            { id: 'orders.cancel', status: 'skipped', reason: 'flaky' },
          ],
          report: { valid: true },
        }),
      }),
    });
    expect(skipRes.overall.result.outcome).toBe('assertion_failure');
    expect(skipRes.overall.result.reason).toBe('contract_or_output_mismatch');
    expect(skipRes.diagnosticCode).toBe('unapproved_skip');
    expect(skipRes.unapprovedSkippedScenarios).toEqual(['core-orders:orders.cancel']);
    expect(skipRes.counts.unapprovedSkipped).toBe(1);
  });

  it('builds approved #79 manifests keeping core, selected_shards, and full_matrix check IDs strictly separate', () => {
    const core = makeDefaultConfig({ mode: 'core' }).config;
    const selected = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;
    const full = makeDefaultConfig({ mode: 'full_matrix' }).config;

    const coreManifest = createGoBusinessProfileFromConfig(core);
    const selectedManifest = createGoBusinessProfileFromConfig(selected);
    const fullManifest = createGoBusinessProfileFromConfig(full);

    expect(coreManifest.checkId).toBe(DEFAULT_GO_G5_CORE_CHECK_ID);
    expect(selectedManifest.checkId).toBe(DEFAULT_GO_G5_SELECTED_CHECK_ID);
    expect(fullManifest.checkId).toBe(DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID);
    expect(
      new Set([coreManifest.checkId, selectedManifest.checkId, fullManifest.checkId]).size,
    ).toBe(3);
    expect(coreManifest.isolation.readOnlyInput).toBe(true);
    expect(coreManifest.isolation.scratchMode).toBe('disposable_outside_checkout');
    expect(coreManifest.isolation.noGitMetadata).toBe(true);
    expect(coreManifest.isolation.noHostCredentials).toBe(true);
    expect(fullManifest.inputs.mode).toBe('full_matrix');
    expect(fullManifest.inputs.fullMatrix).toBe(true);

    // Core/selected cannot impersonate full_matrix check ID and vice versa.
    expect(() =>
      createGoBusinessProfile({
        mode: 'core',
        checkId: DEFAULT_GO_G5_FULL_MATRIX_CHECK_ID,
        inventoryRef: 'go-business-inventory',
        runnerRef: 'go-business-runner',
        approvedSkipIds: [],
        moduleConfig: core.moduleConfig,
        toolchain: core.toolchain,
      }),
    ).toThrow(/full_matrix|checkId/i);

    expect(() =>
      createGoBusinessProfile({
        mode: 'full_matrix',
        checkId: DEFAULT_GO_G5_CORE_CHECK_ID,
        inventoryRef: 'go-business-inventory',
        runnerRef: 'go-business-runner',
        approvedSkipIds: [],
        moduleConfig: full.moduleConfig,
        toolchain: full.toolchain,
      }),
    ).toThrow(/full_matrix|checkId/i);

    // Empty selectedShards fails closed.
    expect(() =>
      createGoBusinessProfile({
        mode: 'selected_shards',
        selectedShards: [],
        inventoryRef: 'go-business-inventory',
        runnerRef: 'go-business-runner',
        approvedSkipIds: [],
        moduleConfig: selected.moduleConfig,
        toolchain: selected.toolchain,
      }),
    ).toThrow(/selectedShards/i);
  });

  it('rejects core pass or mismatched mode/checkId from satisfying full_matrix check', async () => {
    const coreCfg = makeDefaultConfig({ mode: 'core' }).config;
    const fullCfg = makeDefaultConfig({ mode: 'full_matrix' }).config;
    const coreInput = makeCheckInput(coreCfg);

    await expect(
      runGoBusinessCheck(coreInput, fullCfg, {
        inventoryAdapter: makeInventoryAdapter(),
        runnerAdapter: makeShardRunner(),
      }),
    ).rejects.toThrow();

    await expect(
      runGoBusinessCheck(makeCheckInput(fullCfg), coreCfg, {
        inventoryAdapter: makeInventoryAdapter(),
        runnerAdapter: makeShardRunner(),
      }),
    ).rejects.toThrow();
  });

  it('runs only core shards in core mode and all shards only in opt-in full_matrix mode', async () => {
    const coreCfg = makeDefaultConfig({ mode: 'core' }).config;
    const coreExecuted: string[] = [];
    const coreRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({ executedShards: coreExecuted }),
    });
    expect(coreRes.overall.result.outcome).toBe('pass');
    expect(coreRes.overall.classification.isTrustedPass).toBe(true);
    expect(coreExecuted).toEqual(['core-orders', 'core-billing']);
    expect(coreRes.executedShards).toEqual(['core-orders', 'core-billing']);
    expect(coreRes.fullMatrix).toBe(false);
    expect(coreRes.counts).toEqual({
      passed: 4,
      failed: 0,
      approvedSkipped: 0,
      unapprovedSkipped: 0,
      missing: 0,
    });
    expect(conforms(sharedDefinition('VerificationCheckResult'), coreRes.overall.result)).toBe(
      true,
    );

    const fullCfg = makeDefaultConfig({ mode: 'full_matrix' }).config;
    const fullExecuted: string[] = [];
    const fullRes = await runGoBusinessCheck(makeCheckInput(fullCfg), fullCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({ executedShards: fullExecuted }),
    });
    expect(fullRes.overall.result.outcome).toBe('pass');
    expect(fullExecuted).toEqual(['core-orders', 'core-billing', 'ext-analytics']);
    expect(fullRes.fullMatrix).toBe(true);
    expect(fullRes.overall.evidence.fixtureVersions.fullMatrix).toBe('true');
    expect(fullRes.overall.evidence.fixtureVersions.businessMode).toBe('full_matrix');
    expect(fullRes.overall.evidence.fixtureVersions.businessSuite).toBe('1.2.0');
  });

  it('allows explicitly approved skips when remaining scenarios pass and rejects skip masking a failure', async () => {
    const cfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
      approvedSkipIds: ['core-orders:orders.cancel'],
    }).config;

    const okRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [
            { id: 'orders.create', status: 'passed' },
            { id: 'orders.cancel', status: 'skipped', reason: 'approved-quarantine' },
          ],
          report: { valid: true },
        }),
      }),
    });
    expect(okRes.overall.result.outcome).toBe('pass');
    expect(okRes.approvedSkippedScenarios).toEqual(['core-orders:orders.cancel']);
    expect(okRes.unapprovedSkippedScenarios).toEqual([]);
    expect(okRes.counts.approvedSkipped).toBe(1);
    expect(okRes.overall.evidence.counts.skipped).toBe(1);

    // Duplicate entry where an approved skip tries to mask a failure MUST fail closed.
    const maskedRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [
            { id: 'orders.create', status: 'passed' },
            { id: 'orders.cancel', status: 'failed', error: 'constraint violation' },
            { id: 'orders.cancel', status: 'skipped', reason: 'approved-quarantine' },
          ],
          report: { valid: true },
        }),
      }),
    });
    expect(maskedRes.overall.result.outcome).toBe('assertion_failure');
    expect(maskedRes.overall.classification.isTrustedPass).toBe(false);
    expect(maskedRes.failedScenarios).toContain('core-orders:orders.cancel');
  });

  it('keeps failed scenario and non-zero runner/inventory exit as assertion_failure even with clean report', async () => {
    const cfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;

    // 1. Failed scenario assertion.
    const failedRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 1,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: 'FAIL orders.cancel\n',
          scenarios: [
            { id: 'orders.create', status: 'passed' },
            { id: 'orders.cancel', status: 'failed', error: 'boom' },
          ],
          report: { valid: false },
        }),
      }),
    });
    expect(failedRes.overall.result.outcome).toBe('assertion_failure');
    expect(failedRes.overall.result.reason).toBe('assertion_failed');
    expect(failedRes.overall.classification.isRetainedProductFailure).toBe(true);

    // 2. Non-zero runner exit cannot be masked by clean scenarios + valid report.
    const maskedExitRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 2,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'all passed\n',
          stderr: 'post-run check failed\n',
          scenarios: [
            { id: 'orders.create', status: 'passed' },
            { id: 'orders.cancel', status: 'passed' },
          ],
          report: { valid: true },
        }),
      }),
    });
    expect(maskedExitRes.overall.result.outcome).toBe('assertion_failure');
    expect(maskedExitRes.diagnosticCode).toBe('runner_exit_nonzero');
    expect(
      maskedExitRes.overall.evidence.toolExits.find(
        (e) => e.tool === 'go:business-shard:core-orders',
      )?.exitCode,
    ).toBe(2);

    // 3. Non-zero inventory exit cannot be masked by passing shard run.
    const invExitRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter({ exitCode: 3 }),
      runnerAdapter: makeShardRunner(),
    });
    expect(invExitRes.overall.result.outcome).toBe('assertion_failure');
    expect(invExitRes.diagnosticCode).toBe('inventory_exit_nonzero');
    expect(
      invExitRes.overall.evidence.toolExits.find((e) => e.tool === 'go:business-inventory')
        ?.exitCode,
    ).toBe(3);
  });

  it('returns unavailable when inventory prerequisite is missing or runner fails to spawn', async () => {
    const cfg = makeDefaultConfig({ mode: 'core' }).config;
    const invUnavailRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter({
        unavailable: true,
        unavailableReason: 'fixture_unavailable',
        errorCode: 'ENOENT',
      }),
      runnerAdapter: makeShardRunner(),
    });
    expect(invUnavailRes.overall.result.outcome).toBe('unavailable');
    expect(invUnavailRes.overall.result.reason).toBe('fixture_unavailable');
    expect(invUnavailRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(invUnavailRes.diagnosticCode).toBe('inventory_unavailable');

    const runnerUnavailRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: null,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          spawnErrorCode: 'ENOENT',
          stdout: '',
          stderr: '',
        }),
      }),
    });
    expect(runnerUnavailRes.overall.result.outcome).toBe('unavailable');
    expect(runnerUnavailRes.overall.result.reason).toBe('runtime_unavailable');
    expect(runnerUnavailRes.diagnosticCode).toBe('runner_unavailable');
  });

  it('enforces scrubbed env, source immutability, and fail-closed scratch cleanup', async () => {
    const { config, repoRoot, scratchBaseDir } = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    });
    let seenInvEnv: Readonly<Record<string, string>> | undefined;
    let seenRunnerEnv: Readonly<Record<string, string>> | undefined;
    const createdDirs: string[] = [];
    const removedDirs: string[] = [];

    const trackingFs: GoScratchFs = {
      ...defaultGoScratchFs,
      mkdtemp(prefix) {
        const dir = defaultGoScratchFs.mkdtemp(prefix);
        createdDirs.push(dir);
        return dir;
      },
      removeDir(target) {
        removedDirs.push(target);
        defaultGoScratchFs.removeDir(target);
      },
    };

    const okRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter({
        onEnv: (env) => {
          seenInvEnv = env;
        },
      }),
      runnerAdapter: makeShardRunner({
        onRun: (_shard, expected, env) => {
          seenRunnerEnv = env;
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
            report: { valid: true },
          };
        },
      }),
      scratchFs: trackingFs,
    });
    expect(okRes.overall.result.outcome).toBe('pass');
    expect(okRes.scratchCleanedUp).toBe(true);
    expect(okRes.cleanupFailed).toBe(false);
    expect(createdDirs).toHaveLength(1);
    expect(createdDirs[0]!.startsWith(scratchBaseDir)).toBe(true);
    expect(removedDirs).toContain(createdDirs[0]);
    expect(seenInvEnv?.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(seenRunnerEnv?.GITHUB_TOKEN).toBeUndefined();
    expect(seenRunnerEnv?.TMPDIR).toBe(createdDirs[0]);

    // Source mutation during shard execution fails closed.
    const mutRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (_shard, expected) => {
          writeFileSync(
            join(repoRoot, 'service.go'),
            'package bizdemo\n\nfunc Hello() string { return "mutated" }\n',
          );
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
            report: { valid: true },
          };
        },
      }),
    });
    expect(mutRes.sourceImmutable).toBe(false);
    expect(mutRes.diagnosticCode).toBe('source_mutated');
    expect(mutRes.overall.result.outcome).toBe('assertion_failure');

    // Scratch cleanup failure fails closed (unavailable, cleanupFailed=true, never green).
    const cleanFailFs: GoScratchFs = {
      ...defaultGoScratchFs,
      removeDir() {
        throw new Error('EPERM: cleanup denied');
      },
    };
    const cleanFailRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner(),
      scratchFs: cleanFailFs,
    });
    expect(cleanFailRes.overall.result.outcome).toBe('unavailable');
    expect(cleanFailRes.overall.classification.isTrustedPass).toBe(false);
    expect(cleanFailRes.scratchCleanedUp).toBe(false);
    expect(cleanFailRes.cleanupFailed).toBe(true);
    expect(cleanFailRes.diagnosticCode).toBe('cleanup_failed');
  });

  it('rejects empty per-shard inventory, unknown scenario status, and colon-ambiguous skip IDs', async () => {
    // 1. Empty expectedScenarios with scenarios=[] cannot be a trusted pass.
    const emptyCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;
    const emptyRes = await runGoBusinessCheck(makeCheckInput(emptyCfg), emptyCfg, {
      inventoryAdapter: makeInventoryAdapter({
        shards: [{ shardId: 'core-orders', isCore: true, expectedScenarios: [] }],
      }),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [],
          report: { valid: true },
        }),
      }),
    });
    expect(emptyRes.overall.result.outcome).toBe('assertion_failure');
    expect(emptyRes.overall.classification.isTrustedPass).toBe(false);
    expect(emptyRes.diagnosticCode).toBe('inventory_invalid');

    // 2. Unknown runtime scenario status cannot pass and leaves expected scenario uncredited.
    const unknownStatusCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;
    const unknownStatusRes = await runGoBusinessCheck(
      makeCheckInput(unknownStatusCfg),
      unknownStatusCfg,
      {
        inventoryAdapter: makeInventoryAdapter(),
        runnerAdapter: makeShardRunner({
          onRun: () => ({
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: [
              { id: 'orders.create', status: 'passed' },
              { id: 'orders.cancel', status: 'pending' as 'passed' },
            ],
            report: { valid: true },
          }),
        }),
      },
    );
    expect(unknownStatusRes.overall.result.outcome).toBe('assertion_failure');
    expect(unknownStatusRes.overall.classification.isTrustedPass).toBe(false);

    // 3. Colon inside shardId/scenarioId rejected so 'alpha:b' + 'one' cannot collide with 'alpha' + 'b:one'.
    const colonCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['alpha'],
      approvedSkipIds: ['alpha:b:one'],
    }).config;
    const colonRes = await runGoBusinessCheck(makeCheckInput(colonCfg), colonCfg, {
      inventoryAdapter: makeInventoryAdapter({
        shards: [{ shardId: 'alpha', isCore: true, expectedScenarios: ['b:one'] }],
      }),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: [{ id: 'b:one', status: 'skipped' }],
          report: { valid: true },
        }),
      }),
    });
    expect(colonRes.overall.result.outcome).toBe('assertion_failure');
    expect(colonRes.overall.classification.isTrustedPass).toBe(false);
  });

  it('rejects pinned fixtureVersion drift or missing observation instead of overwriting pins', async () => {
    const cfg: GoBusinessConfig = {
      ...makeDefaultConfig({ mode: 'core' }).config,
      fixtureVersions: { businessSuite: '3.0.0' },
    };

    // Inventory reports 1.2.0 while manifest pinned 3.0.0 -> must fail closed.
    const driftRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner(),
    });
    expect(driftRes.overall.result.outcome).toBe('assertion_failure');
    expect(driftRes.overall.classification.isTrustedPass).toBe(false);
    expect(driftRes.diagnosticCode).toBe('fixture_version_mismatch');
    expect(driftRes.overall.evidence.fixtureVersions.businessSuite).toBe('3.0.0');

    // Inventory omits pinned fixtureVersion -> must fail closed.
    const missingPinRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'ok',
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            shards: DEFAULT_INVENTORY_SHARDS,
          };
        },
      },
      runnerAdapter: makeShardRunner(),
    });
    expect(missingPinRes.overall.result.outcome).toBe('assertion_failure');
    expect(missingPinRes.diagnosticCode).toBe('fixture_version_mismatch');

    // Matching pinned fixtureVersion passes.
    const matchRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'ok',
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            shards: DEFAULT_INVENTORY_SHARDS,
            fixtureVersions: { businessSuite: '3.0.0' },
          };
        },
      },
      runnerAdapter: makeShardRunner(),
    });
    expect(matchRes.overall.result.outcome).toBe('pass');
  });

  it('always excludes canonical repoRoot from scratchBaseDir even when checkoutRoots omits repoRoot', async () => {
    const unrelatedDir = makeTempDir('go-g5-unrelated-');
    const repoRoot = makeTempDir('go-g5-repo-inside-');
    const cfg: GoBusinessConfig = {
      ...makeDefaultConfig({ repoRoot, scratchBaseDir: repoRoot, mode: 'core' }).config,
      checkoutRoots: [unrelatedDir],
    };
    const executed: string[] = [];
    const res = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({ executedShards: executed }),
    });
    expect(res.overall.result.outcome).toBe('unavailable');
    expect(res.overall.result.reason).toBe('sandbox_denied');
    expect(res.diagnosticCode).toBe('scratch_inside_checkout');
    expect(executed).toEqual([]);
  });

  it('separates partial/incomplete observations from complete reports and retains affirmative failures', async () => {
    const cfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;

    // 1. ENOENT spawn failure with null exit and scenarios=[] is unavailable, NOT missing_scenario.
    const enoentRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: null,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          spawnErrorCode: 'ENOENT',
          stdout: '',
          stderr: '',
          scenarios: [],
        }),
      }),
    });
    expect(enoentRes.overall.result.outcome).toBe('unavailable');
    expect(enoentRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(enoentRes.missingScenarios).toEqual([]);

    // 2. Timed out + exitCode 1 retains product failure.
    const timeoutFailRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 1,
          signal: 'SIGTERM',
          timedOut: true,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: 'assertion boom',
        }),
      }),
    });
    expect(timeoutFailRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(timeoutFailRes.overall.result.outcome).not.toBe('pass');

    // 3. Explicit report.valid=false with omitted scenarios and timedOut=true retains product failure.
    const invalidReportTimeoutRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: null,
          signal: null,
          timedOut: true,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: 'invalid',
          report: { valid: false, reason: 'assertion_failed' },
        }),
      }),
    });
    expect(invalidReportTimeoutRes.overall.classification.isRetainedProductFailure).toBe(true);

    // 4. Failed scenario with null exit retains failure counts and isRetainedProductFailure.
    const failedNullExitRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: null,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: 'FAIL',
          scenarios: [{ id: 'orders.create', status: 'failed', error: 'bad balance' }],
        }),
      }),
    });
    expect(failedNullExitRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(failedNullExitRes.counts.failed).toBe(1);
    expect(failedNullExitRes.failedScenarios).toEqual(['core-orders:orders.create']);
  });

  it('enforces monotonic timeout, combined output byte limit, and stops dispatch on unreaped shard', async () => {
    const cfg = makeDefaultConfig({ mode: 'core' }).config;

    // 1. 45ms delayed runner with options.timeoutMs=10 times out and does not run second shard.
    const slowExecuted: string[] = [];
    const slowRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      timeoutMs: 10,
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        executedShards: slowExecuted,
        onRun: async () => {
          await new Promise((resolve) => setTimeout(resolve, 45));
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: [
              { id: 'orders.create', status: 'passed' },
              { id: 'orders.cancel', status: 'passed' },
            ],
            report: { valid: true },
          };
        },
      }),
    });
    expect(slowRes.overall.result.outcome).toBe('unavailable');
    expect(slowRes.overall.result.reason).toBe('execution_timed_out');
    expect(slowExecuted).toEqual(['core-orders']);

    // 2. 70000 stdout bytes with outputTruncated=false fails closed as output_truncated.
    const singleCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;
    const bigOutRes = await runGoBusinessCheck(makeCheckInput(singleCfg), singleCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (_shard, expected) => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'x'.repeat(70_000),
          stderr: '',
          scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
          report: { valid: true },
        }),
      }),
    });
    expect(bigOutRes.overall.result.outcome).toBe('unknown');
    expect(bigOutRes.overall.result.reason).toBe('missing_evidence');
    expect(bigOutRes.diagnosticCode).toBe('output_truncated');
  });

  it('reuses approved Go env/cache policy and validates observed preparedDepsMetadata snapshots', async () => {
    const repoRoot = makeTempDir('go-g5-deps-repo-');
    const scratchBaseDir = makeTempDir('go-g5-deps-scratch-');
    createSyntheticRepo(repoRoot);
    const goMod = readFileSync(join(repoRoot, 'go.mod'), 'utf8');
    const preparedDepsMetadata = { lock: 'v1', modules: 3 };
    const moduleDigests = computeGoModuleDigests({ goMod, preparedDepsMetadata });

    const cfg: GoBusinessConfig = {
      ...makeDefaultConfig({ repoRoot, scratchBaseDir, mode: 'core' }).config,
      moduleDigests,
    };

    // Missing observed preparedDepsMetadata fails closed.
    await expect(
      runGoBusinessCheck(makeCheckInput(cfg), cfg, {
        inventoryAdapter: makeInventoryAdapter(),
        runnerAdapter: makeShardRunner(),
      }),
    ).rejects.toThrow(/preparedDepsMetadata/);

    // Matching observed preparedDepsMetadata passes and enforces Go env/cache pins.
    let seenRunnerEnv: Readonly<Record<string, string>> | undefined;
    const okRes = await runGoBusinessCheck(makeCheckInput(cfg), cfg, {
      preparedDepsMetadata,
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (_shard, expected, env) => {
          seenRunnerEnv = env;
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
            report: { valid: true },
          };
        },
      }),
    });
    expect(okRes.overall.result.outcome).toBe('pass');
    expect(seenRunnerEnv?.GOENV).toBe('off');
    expect(seenRunnerEnv?.GOWORK).toBe('off');
    expect(seenRunnerEnv?.GOCACHE).toBeUndefined();
    expect(seenRunnerEnv?.XDG_CACHE_HOME).toBeTruthy();
    expect(seenRunnerEnv?.XDG_CACHE_HOME).not.toBe(seenRunnerEnv?.HOME);
  });

  it('rejects null/non-array shard scenarios, non-ok inventory status, and non-boolean report.valid without passing or throwing', async () => {
    const coreCfg = makeDefaultConfig({ mode: 'core' }).config;

    // 1. core-orders passes, core-billing returns scenarios: null -> must NOT pass!
    const nullScenariosRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (shardId, expected) => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: (shardId === 'core-billing'
            ? null
            : expected.map((id) => ({ id, status: 'passed' as const }))) as unknown as {
            id: string;
            status: 'passed';
          }[],
          report: { valid: true },
        }),
      }),
    });
    expect(nullScenariosRes.overall.result.outcome).not.toBe('pass');
    expect(nullScenariosRes.overall.classification.isTrustedPass).toBe(false);

    // 2. scenarios: {} -> must fail closed without throwing!
    const objScenariosRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: {} as unknown as { id: string; status: 'passed' }[],
          report: { valid: true },
        }),
      }),
    });
    expect(objScenariosRes.overall.result.outcome).not.toBe('pass');
    expect(objScenariosRes.overall.classification.isTrustedPass).toBe(false);

    // 3. inventory status='failed' with exitCode=0 -> must NOT pass!
    const failedInvStatusRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'failed' as 'ok',
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            shards: DEFAULT_INVENTORY_SHARDS,
            fixtureVersions: { businessSuite: '1.2.0' },
          };
        },
      },
      runnerAdapter: makeShardRunner(),
    });
    expect(failedInvStatusRes.overall.result.outcome).not.toBe('pass');
    expect(failedInvStatusRes.overall.classification.isTrustedPass).toBe(false);

    // 4. inventory shards non-array -> must fail closed without throwing!
    const badShardsRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'ok',
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            shards: null as unknown as typeof DEFAULT_INVENTORY_SHARDS,
            fixtureVersions: { businessSuite: '1.2.0' },
          };
        },
      },
      runnerAdapter: makeShardRunner(),
    });
    expect(badShardsRes.overall.result.outcome).not.toBe('pass');
    expect(badShardsRes.overall.classification.isTrustedPass).toBe(false);

    // 5. report.valid='false' string -> must NOT pass!
    const strReportValidRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (_shard, expected) => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
          report: { valid: 'false' as unknown as boolean },
        }),
      }),
    });
    expect(strReportValidRes.overall.result.outcome).not.toBe('pass');
    expect(strReportValidRes.overall.classification.isTrustedPass).toBe(false);
  });

  it('enforces monotonic elapsed time at settlement when runShard synchronously blocks with Atomics.wait and retains late failures', async () => {
    const sleepSync = (ms: number) => {
      const sab = new SharedArrayBuffer(4);
      const view = new Int32Array(sab);
      Atomics.wait(view, 0, 0, ms);
    };

    // 1. Single shard blocking 85ms under timeoutMs=40 -> must time out, NEVER pass!
    const singleCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;
    const lateSingleRes = await runGoBusinessCheck(makeCheckInput(singleCfg), singleCfg, {
      timeoutMs: 40,
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (_shard, expected) => {
          sleepSync(85);
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
            report: { valid: true },
          };
        },
      }),
    });
    expect(lateSingleRes.overall.result.outcome).toBe('unavailable');
    expect(lateSingleRes.overall.result.reason).toBe('execution_timed_out');
    expect(lateSingleRes.overall.classification.isTrustedPass).toBe(false);

    // 2. Final core shard blocking 85ms under timeoutMs=40 -> must NOT pass!
    const coreCfg = makeDefaultConfig({ mode: 'core' }).config;
    const lateFinalRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      timeoutMs: 40,
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: (shardId, expected) => {
          if (shardId === 'core-billing') sleepSync(85);
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: 'ok\n',
            stderr: '',
            scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
            report: { valid: true },
          };
        },
      }),
    });
    expect(lateFinalRes.overall.result.outcome).toBe('unknown');
    expect(lateFinalRes.overall.result.reason).toBe('mixed_observations');
    expect(lateFinalRes.overall.classification.isTrustedPass).toBe(false);
    expect(lateFinalRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(lateFinalRes.diagnosticCode).toBe('execution_timed_out');

    // 3. First shard blocks 85ms and returns a failure -> retains failure and does NOT run second shard!
    const lateFailExecuted: string[] = [];
    const lateFailRes = await runGoBusinessCheck(makeCheckInput(coreCfg), coreCfg, {
      timeoutMs: 40,
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        executedShards: lateFailExecuted,
        onRun: () => {
          sleepSync(85);
          return {
            exitCode: 1,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            stdout: '',
            stderr: 'boom',
            scenarios: [{ id: 'orders.create', status: 'failed' as const }],
            report: { valid: false, reason: 'assertion_failed' },
          };
        },
      }),
    });
    expect(lateFailExecuted).toEqual(['core-orders']);
    expect(lateFailRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(lateFailRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(lateFailRes.failedScenarios).toEqual(['core-orders:orders.create']);
  });

  it('does not infer missing scenarios or pins from signal-only interruption or clean timeout, while retaining inventory nonzero exit on timeout', async () => {
    const singleCfg = makeDefaultConfig({
      mode: 'selected_shards',
      selectedShards: ['core-orders'],
    }).config;

    // 1. Signal-only interruption (exitCode=null, signal=SIGTERM, reaped=true, timedOut=false, scenarios=[])
    const sigRes = await runGoBusinessCheck(makeCheckInput(singleCfg), singleCfg, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: null,
          signal: 'SIGTERM',
          timedOut: false,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: '',
          scenarios: [],
        }),
      }),
    });
    expect(sigRes.overall.result.outcome).toBe('unavailable');
    expect(sigRes.overall.result.reason).toBe('execution_interrupted');
    expect(sigRes.overall.classification.isRetainedProductFailure).toBe(false);
    expect(sigRes.missingScenarios).toEqual([]);

    // 2. Clean timeout without report when pinned fixtureVersion would come from shard
    const pinCfg: GoBusinessConfig = {
      ...singleCfg,
      fixtureVersions: { businessSuite: '3.0.0' },
    };
    const cleanTimeoutPinRes = await runGoBusinessCheck(makeCheckInput(pinCfg), pinCfg, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'ok',
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: true,
            outputTruncated: false,
            shards: DEFAULT_INVENTORY_SHARDS,
          };
        },
      },
      runnerAdapter: makeShardRunner({
        onRun: () => ({
          exitCode: null,
          signal: 'SIGKILL',
          timedOut: true,
          reaped: true,
          outputTruncated: false,
          stdout: '',
          stderr: '',
        }),
      }),
    });
    expect(cleanTimeoutPinRes.overall.result.outcome).toBe('unavailable');
    expect(cleanTimeoutPinRes.overall.result.reason).toBe('execution_timed_out');
    expect(cleanTimeoutPinRes.overall.classification.isRetainedProductFailure).toBe(false);

    // 3. Inventory status='ok' + exitCode=1 + timedOut=true retains non-retryable product failure
    const invTimeoutFailRes = await runGoBusinessCheck(makeCheckInput(singleCfg), singleCfg, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'ok',
            exitCode: 1,
            signal: 'SIGTERM',
            timedOut: true,
            reaped: true,
            outputTruncated: false,
            shards: DEFAULT_INVENTORY_SHARDS,
            fixtureVersions: { businessSuite: '1.2.0' },
          };
        },
      },
      runnerAdapter: makeShardRunner(),
    });
    expect(invTimeoutFailRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(invTimeoutFailRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(invTimeoutFailRes.overall.result.outcome).not.toBe('pass');
  });
  it('rejects non-boolean inventory entry isCore string before resolving core subset while preserving absent and false noncore entries', async () => {
    const { config } = makeDefaultConfig({ mode: 'core' });

    // 1. shards[1].isCore as truthy string "true" must fail closed with zero shards dispatched.
    const badExecuted: string[] = [];
    const badShards: BusinessShardInventoryEntry[] = [
      DEFAULT_INVENTORY_SHARDS[0]!,
      {
        ...DEFAULT_INVENTORY_SHARDS[1]!,
        isCore: 'true' as unknown as boolean,
      },
      DEFAULT_INVENTORY_SHARDS[2]!,
    ];
    const badRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter({ shards: badShards }),
      runnerAdapter: makeShardRunner({ executedShards: badExecuted }),
    });
    expect(badRes.overall.result.outcome).not.toBe('pass');
    expect(badRes.overall.classification.isTrustedPass).toBe(false);
    expect(badRes.diagnosticCode).toBe('inventory_invalid');
    expect(badExecuted).toEqual([]);
    expect(conforms(sharedDefinition('VerificationCheckResult'), badRes.overall.result)).toBe(true);

    // 2. Legitimate isCore: false and absent isCore non-core entries remain allowed.
    const okExecuted: string[] = [];
    const okShards: BusinessShardInventoryEntry[] = [
      { shardId: 'core-orders', isCore: true, expectedScenarios: ['orders.create'] },
      { shardId: 'ext-false', isCore: false, expectedScenarios: ['ext.one'] },
      { shardId: 'ext-absent', expectedScenarios: ['ext.two'] },
    ];
    const okRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter({ shards: okShards }),
      runnerAdapter: makeShardRunner({ executedShards: okExecuted }),
    });
    expect(okRes.overall.result.outcome).toBe('pass');
    expect(okRes.overall.classification.isTrustedPass).toBe(true);
    expect(okExecuted).toEqual(['core-orders']);
  });

  it('rejects non-boolean reaped string on inventory and first core shard without dispatching subsequent shards while retaining affirmative failures', async () => {
    const { config } = makeDefaultConfig({ mode: 'core' });

    // 1. reaped="false" on healthy inventory response fails closed with zero shards dispatched.
    const invExecuted: string[] = [];
    const badInvRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return {
            status: 'ok',
            exitCode: 0,
            signal: null,
            timedOut: false,
            reaped: 'false' as unknown as boolean,
            outputTruncated: false,
            shards: DEFAULT_INVENTORY_SHARDS,
            fixtureVersions: { businessSuite: '1.2.0' },
            stdout: 'ok\n',
            stderr: '',
          };
        },
      },
      runnerAdapter: makeShardRunner({ executedShards: invExecuted }),
    });
    expect(badInvRes.overall.result.outcome).not.toBe('pass');
    expect(badInvRes.overall.classification.isTrustedPass).toBe(false);
    expect(invExecuted).toEqual([]);
    expect(conforms(sharedDefinition('VerificationCheckResult'), badInvRes.overall.result)).toBe(
      true,
    );

    // 2. reaped="false" on first core shard fails closed and does NOT dispatch second core shard.
    const shardExecuted: string[] = [];
    const badShardRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        executedShards: shardExecuted,
        onRun: (_shardId, expected) => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          reaped: 'false' as unknown as boolean,
          outputTruncated: false,
          stdout: 'ok\n',
          stderr: '',
          scenarios: expected.map((id) => ({ id, status: 'passed' as const })),
          report: { valid: true },
        }),
      }),
    });
    expect(badShardRes.overall.result.outcome).not.toBe('pass');
    expect(badShardRes.overall.classification.isTrustedPass).toBe(false);
    expect(shardExecuted).toEqual(['core-orders']);
    expect(conforms(sharedDefinition('VerificationCheckResult'), badShardRes.overall.result)).toBe(
      true,
    );

    // 3. reaped="false" on first core shard with affirmative failure retains failure and stops dispatch.
    const failExecuted: string[] = [];
    const badShardFailRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        executedShards: failExecuted,
        onRun: (_shardId, expected) => ({
          exitCode: 1,
          signal: null,
          timedOut: false,
          reaped: 'false' as unknown as boolean,
          outputTruncated: false,
          stdout: '',
          stderr: 'failure\n',
          scenarios: expected.map((id, i) => ({
            id,
            status: i === 0 ? ('passed' as const) : ('failed' as const),
          })),
          report: { valid: false, reason: 'assertion_failed' },
        }),
      }),
    });
    expect(badShardFailRes.overall.result.outcome).not.toBe('pass');
    expect(badShardFailRes.overall.classification.isRetainedProductFailure).toBe(true);
    expect(badShardFailRes.overall.classification.isRetryableUnavailable).toBe(false);
    expect(failExecuted).toEqual(['core-orders']);
    expect(
      conforms(sharedDefinition('VerificationCheckResult'), badShardFailRes.overall.result),
    ).toBe(true);
  });

  it('handles null top-level inventory and first-shard settlements as structured nonpasses without throwing or dispatching later shards', async () => {
    const { config } = makeDefaultConfig({ mode: 'core' });

    // 1. null top-level inventory settlement fails closed without throwing and dispatches zero shards.
    const invExecuted: string[] = [];
    const nullInvRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: {
        inventoryRef: 'go-business-inventory',
        async listInventory() {
          return null as unknown as Awaited<ReturnType<BusinessInventoryAdapter['listInventory']>>;
        },
      },
      runnerAdapter: makeShardRunner({ executedShards: invExecuted }),
    });
    expect(nullInvRes.overall.result.outcome).not.toBe('pass');
    expect(nullInvRes.overall.classification.isTrustedPass).toBe(false);
    expect(nullInvRes.diagnosticCode).toBe('inventory_invalid');
    expect(invExecuted).toEqual([]);
    expect(conforms(sharedDefinition('VerificationCheckResult'), nullInvRes.overall.result)).toBe(
      true,
    );

    // 2. null top-level first-shard settlement fails closed without throwing or dispatching second shard.
    const shardExecuted: string[] = [];
    const nullShardRes = await runGoBusinessCheck(makeCheckInput(config), config, {
      inventoryAdapter: makeInventoryAdapter(),
      runnerAdapter: makeShardRunner({
        executedShards: shardExecuted,
        onRun: () => null as unknown as BusinessShardRunResult,
      }),
    });
    expect(nullShardRes.overall.result.outcome).not.toBe('pass');
    expect(nullShardRes.overall.classification.isTrustedPass).toBe(false);
    expect(shardExecuted).toEqual(['core-orders']);
    expect(conforms(sharedDefinition('VerificationCheckResult'), nullShardRes.overall.result)).toBe(
      true,
    );
  });
});
