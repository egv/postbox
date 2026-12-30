import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  OvernightLifecycleController,
  readEncryptedOvernightArchive,
  type OvernightArchiveEnvelope,
} from '../src/adapters/overnight-lifecycle';
import { QuotaRamGuard } from '../src/adapters/quota-ram-guard';
import type { ProviderDriver } from '../src/adapters/providers/types';
import { SharedRunner, type RunnerOptions } from '../src/adapters/shared-runner';
import { parseOvernightUpArgs } from '../src/cli/pool-coordinator';
import { poolInviteContract } from '../src/contracts/runner-pool';
import { FakeClock } from '../src/domain/clock';
import { isDeterministicQuotaFailure, selectModelCandidate } from '../src/domain/model-failover';
import type { QuotaWindowState } from '../src/domain/wave1-types';
import { mergeCrewConfig, validateCrewFileConfig } from '../src/services/project-config';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { PoolInvitesService } from '../src/services/pool-invites';
import { tenant, tokens } from './helpers/shared-026';
import { runnerHarness } from './helpers/shared-026.runner';

const candidates = [
  { provider: 'claude-code', model: 'opus[1m]' },
  { provider: 'bb' },
  { provider: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'xhigh' },
];
const available = ['claude-code', 'codex'];
const exec = promisify(execFile);

async function stepPreparedClaims(runner: SharedRunner) {
  await runner.step();
  const internal = runner as unknown as {
    peerClaimPreparations: Map<
      string,
      { execution: Promise<void>; settled: boolean; ready: boolean }
    >;
  };
  const preparations = [...internal.peerClaimPreparations.values()];
  await Promise.all(preparations.map((preparation) => preparation.execution));
  if (preparations.some((preparation) => preparation.settled && preparation.ready))
    await runner.step();
}

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd },
  );
  return stdout.trim();
}

function driver(id: ProviderDriver['id'], executeTurn: ProviderDriver['executeTurn']) {
  return {
    id,
    detect: async () => process.execPath,
    executeTurn: vi.fn(executeTurn),
    classifyQuotaError: () => null,
  } satisfies ProviderDriver;
}

async function turnkeyFixture(planning = false) {
  const h = await runnerHarness('memory', planning);
  const app = buildApp(h.services);
  const remoteUrl = join(h.root, 'remote.git');
  const files = new Map<string, Buffer>();
  const planningAuthorityReplies: unknown[] = [];
  let statusUnavailable = false;
  const close = async () => {
    await app.close();
    await h.close();
  };
  try {
    await git(h.workspaceRoot, 'checkout', '-b', 'main');
    await git(h.workspaceRoot, 'add', '.');
    await git(h.workspaceRoot, 'commit', '-m', 'Initial commit');
    await git(h.root, 'clone', '--bare', h.workspaceRoot, remoteUrl);
    app.get('/fixture/*', (request, reply) => {
      const file = files.get(request.url);
      return file ?? reply.code(404).send();
    });
    app.addHook('onRequest', async (request, reply) => {
      if (statusUnavailable && request.url === '/v1/shared/status') return reply.code(503).send({});
    });
    app.addHook('onSend', async (request, reply, payload) => {
      if (
        request.url === poolInviteContract.planningAuthority.path &&
        reply.statusCode === 200 &&
        typeof payload === 'string'
      )
        planningAuthorityReplies.push(JSON.parse(payload));
      return payload;
    });
    registerPoolJoinRoutes(
      app,
      new PoolInvitesService({
        coordinatorUrl: h.baseUrl,
        binaryBaseUrl: h.baseUrl,
        clock: h.clock,
        store: h.store,
        bus: h.services.bus,
        wakeup: h.services.wakeup,
        shared: h.shared,
        publicationRemote: () => remoteUrl,
        verifyGitHubIdentity: async () => null,
      }),
    );
    const coordinatorUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    h.services.config.shared!.artifactOrigins!.push(coordinatorUrl);
    const postboxHome = join(h.root, 'pool');
    const turnkey: NonNullable<RunnerOptions['turnkey']> = {
      driver: driver('claude-code', async () => {
        throw new Error('test must configure a primary turn');
      }),
      postboxHome,
      repoScope: 'owner/repo',
      remoteUrl,
      baseBranch: 'main',
      publishArtifacts: async ({ files: sourceFiles, manifest, evidence, reviewedSha }) => {
        const prefix = '/fixture/' + reviewedSha;
        files.set(prefix + '/manifest.json', Buffer.from(manifest));
        files.set(prefix + '/evidence.json', Buffer.from(evidence));
        for (const [path, content] of sourceFiles) files.set(prefix + '/' + path, content);
        return {
          sourceUri: coordinatorUrl + prefix + '/manifest.json',
          evidenceUri: coordinatorUrl + prefix + '/evidence.json',
        };
      },
    };
    const { acceptedDesignReceiptId, ...runnerConfig } = h.config;
    const config = {
      ...runnerConfig,
      ...(planning ? {} : { acceptedDesignReceiptId }),
      coordinatorUrl,
      artifactOrigins: [coordinatorUrl],
      maxConcurrent: 1,
      profiles: h.config.profiles.map((profile) => ({ ...profile, provider: 'claude-code' })),
      workspaces: h.config.workspaces.map((workspace) => ({
        ...workspace,
        root: join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1'),
      })),
    };
    return {
      h,
      turnkey,
      config,
      close,
      planningAuthorityReplies,
      setStatusUnavailable: (value: boolean) => {
        statusUnavailable = value;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function pause(clock: FakeClock, provider: QuotaWindowState['provider'], durationMs: number) {
  return {
    provider,
    state: 'paused_limit' as const,
    utilizationPct: null,
    resetsAt: new Date(clock.now().getTime() + durationMs).toISOString(),
    updatedAt: clock.now().toISOString(),
    reason: 'Usage limit reached',
  };
}

describe('ordered role model policy', () => {
  it('merges validated fallbacks and rejects invalid candidates', () => {
    const config = validateCrewFileConfig({
      roles: { worker: { kind: 'worker', fallbacks: candidates } },
    });
    expect(mergeCrewConfig([], config).roles[0]?.fallbacks).toEqual(candidates);
    for (const fallbacks of [
      [{}],
      [{ provider: 'invalid provider' }],
      [{ model: '--model' }],
      [{ reasoningLevel: 'invalid level' }],
      [candidates[0], candidates[0]],
      Array.from({ length: 5 }, (_, i) => ({ model: `model-${i}` })),
    ])
      expect(() => validateCrewFileConfig({ roles: { worker: { fallbacks } } })).toThrowError(
        expect.objectContaining({ code: 'INVALID_BODY' }),
      );
  });

  it('withholds paused providers, skips unavailable drivers and restores the primary', () => {
    const clock = new FakeClock();
    const guard = new QuotaRamGuard({ clock });
    const primary = pause(clock, 'claude-code', 60_000);
    const fallback = pause(clock, 'codex', 30_000);
    expect(selectModelCandidate(candidates, [], ['codex'], clock.now()).reason).toBe(
      'provider_unavailable',
    );
    expect(isDeterministicQuotaFailure({ kind: 'failed', quota: primary })).toBe(false);
    expect(
      isDeterministicQuotaFailure({ kind: 'quota', quota: { ...primary, state: 'soft_throttle' } }),
    ).toBe(false);
    guard.recordQuota(primary);
    expect(guard.selectCandidate(candidates, available)).toMatchObject({
      selected: candidates[2],
      fallbackIndex: 2,
      reason: 'primary_quota_hibernating',
      earliestResetAt: primary.resetsAt,
    });
    guard.recordQuota(fallback);
    expect(guard.selectCandidate(candidates, available)).toMatchObject({
      selected: null,
      waitReason: 'quota_hibernating',
      earliestResetAt: fallback.resetsAt,
    });
    clock.advanceMs(30_000);
    expect(guard.selectCandidate(candidates, available).selected).toEqual(candidates[2]);
    clock.advanceMs(30_000);
    expect(guard.selectCandidate(candidates, available).selected).toEqual(candidates[0]);
  });
});

it('parses overnight flags into runner options and rejects malformed or unarmed options', () => {
  const key = Buffer.alloc(32, 7).toString('base64');
  const env = { CUSTOM_KEY: key };
  expect(parseOvernightUpArgs([], env)).toBeUndefined();
  expect(
    parseOvernightUpArgs(
      [
        '--overnight',
        '--idle-grace-ms',
        '123',
        '--archive-path',
        'out.json',
        '--archive-key-env',
        'CUSTOM_KEY',
      ],
      env,
    ),
  ).toMatchObject({
    enabled: true,
    idleGraceMs: 123,
    archivePath: 'out.json',
    archiveKeyEnv: 'CUSTOM_KEY',
    env,
  });
  for (const args of [
    ['--idle-grace-ms', '0'],
    ['--overnight', '--idle-grace-ms', '-1'],
    ['--overnight', '--idle-grace-ms', '1e3'],
    ['--overnight', '--archive-path'],
    ['--overnight', '--archive-key-env', 'bad key'],
    ['--overnight', '--archive-path', '--archive-key-env', 'CUSTOM_KEY'],
    ['--overnight', '--overnight'],
  ])
    expect(() => parseOvernightUpArgs(args, env)).toThrow();
});

it('reclaims the same attempt across hard quota windows and archives the selected provider and commit', async () => {
  const { h, turnkey, config, close } = await turnkeyFixture();
  const primaryPause = pause(h.clock, 'claude-code', 60_000);
  const fallbackPause = pause(h.clock, 'codex', 30_000);
  const commits: string[] = [];
  const complete: ProviderDriver['executeTurn'] = async ({ cwd }) => {
    await writeFile(join(cwd, 'changed.txt'), 'fixture change\n');
    await git(cwd, 'add', 'changed.txt');
    await git(cwd, 'commit', '-m', 'Complete work');
    commits.push(await git(cwd, 'rev-parse', 'HEAD'));
    return {
      kind: 'completed',
      sessionId: 'session-from-provider',
      outcome: {
        outcome: 'completed',
        checks: [{ name: 'test', status: 'pass' }],
      },
    };
  };
  const primary = driver('claude-code', complete);
  primary.executeTurn.mockResolvedValueOnce({
    kind: 'quota',
    quota: primaryPause,
    sessionId: null,
  });
  const fallback = driver('codex', complete);
  fallback.executeTurn.mockResolvedValueOnce({
    kind: 'quota',
    quota: fallbackPause,
    sessionId: null,
  });
  const missing = driver('bb', async () => {
    throw new Error('unexpected BB launch');
  });
  const key = randomBytes(32);
  const archivePath = join(h.root, 'turnkey-overnight.json');
  const runner = new SharedRunner(config, {
    now: () => h.clock.now().getTime(),
    turnkey: {
      ...turnkey,
      driver: primary,
      fallbackDrivers: { bb: { ...missing, detect: async () => null }, codex: fallback },
      roleModels: { worker: { ...candidates[0], fallbacks: candidates.slice(1) } },
    },
    overnight: {
      enabled: true,
      idleGraceMs: 0,
      archivePath,
      env: { POSTBOX_OVERNIGHT_ARCHIVE_KEY: key.toString('hex') },
    },
  });
  try {
    await stepPreparedClaims(runner);
    await runner.settle();
    expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ attempt: 0, state: 'ready' });
    await stepPreparedClaims(runner);
    await runner.settle();
    expect(fallback.executeTurn).toHaveBeenCalledTimes(1);
    expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ attempt: 0, state: 'ready' });
    await stepPreparedClaims(runner);
    expect(runner.contributorStatus().waitReason).toBe('quota_hibernating');
    expect(runner.events).toContainEqual(
      expect.objectContaining({ event: 'slot_waiting', earliestResetAt: fallbackPause.resetsAt }),
    );
    expect(await runner.finishOvernight()).toBe(false);
    h.clock.advanceMs(30_000);
    await stepPreparedClaims(runner);
    await runner.settle();
    expect(fallback.executeTurn).toHaveBeenCalledTimes(2);
    expect(fallback.executeTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'gpt-6.2-sol',
        reasoningLevel: 'xhigh',
        resumeSessionId: undefined,
      }),
    );
    expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ attempt: 0, state: 'completed' });
    h.clock.advanceMs(30_000);
    const second = h.publishFixtureWork('after-primary-reset');
    await stepPreparedClaims(runner);
    await runner.settle();
    expect(primary.executeTurn).toHaveBeenCalledTimes(2);
    expect(primary.executeTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'opus[1m]' }),
    );
    expect(missing.executeTurn).not.toHaveBeenCalled();
    expect(h.store.getTask(tenant, second)).toMatchObject({ attempt: 0, state: 'completed' });
    expect(runner.events.filter(({ event }) => event === 'quota_released')).toEqual(
      [0, 0].map((attempt) => expect.objectContaining({ attempt, retryCost: 0 })),
    );
    const signal = AbortSignal.timeout(8_000);
    await runner.run(signal, 10);
    expect(signal.aborted).toBe(false);
    const summary = await readEncryptedOvernightArchive(archivePath, key);
    expect(summary.turnOutcomes.map(({ commitSha }) => commitSha).filter(Boolean)).toEqual(commits);
    expect(summary.counts).toEqual({ turnOutcomes: 4, failovers: 2 });
    expect(summary.failoverEvents).toEqual(
      [0, 1].map(() =>
        expect.objectContaining({
          fromProvider: 'claude-code',
          toProvider: 'codex',
          resetsAt: primaryPause.resetsAt,
          fallbackIndex: 2,
          reason: 'primary_quota_hibernating',
        }),
      ),
    );
    expect(JSON.stringify(summary)).not.toContain(tokens.contributor);
  } finally {
    await runner.stop();
    await close();
  }
}, 60_000);

it('keeps ordinary provider errors on the configured driver and drains after confirmed lease expiry', async () => {
  const { h, turnkey, config, close, setStatusUnavailable } = await turnkeyFixture();
  const primary = driver('claude-code', async () => {
    throw new Error('exit 1');
  });
  const fallback = driver('codex', async () => {
    throw new Error('unexpected fallback');
  });
  const key = randomBytes(32);
  const archivePath = join(h.root, 'after-lease-expiry.json');
  const runner = new SharedRunner(config, {
    now: () => h.clock.now().getTime(),
    turnkey: {
      ...turnkey,
      driver: primary,
      fallbackDrivers: { codex: fallback },
      roleModels: { worker: { fallbacks: [candidates[2]!] } },
    },
    overnight: parseOvernightUpArgs(
      ['--overnight', '--idle-grace-ms', '100', '--archive-path', archivePath],
      { POSTBOX_OVERNIGHT_ARCHIVE_KEY: key.toString('hex') },
    ),
  });
  try {
    await stepPreparedClaims(runner);
    await runner.settle();
    await stepPreparedClaims(runner);
    expect(primary.executeTurn).toHaveBeenCalledTimes(1);
    expect(fallback.executeTurn).not.toHaveBeenCalled();
    expect(runner.contributorStatus().quota).toBeNull();
    expect(runner.events.map(({ event }) => event)).toContain('provider_result_rejected');
    expect(runner.events.map(({ event }) => event)).not.toContain('quota_released');
    expect(runner.events.map(({ event }) => event)).not.toContain('provider_failover');
    const lease = () => h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!;
    const expiresAt = Date.parse(lease().leaseExpiresAt);
    while (h.clock.now().getTime() + 20_000 < expiresAt) {
      h.clock.advanceMs(20_000);
      await stepPreparedClaims(runner);
    }
    expect(lease().state).toBe('active');
    expect(runner.contributorStatus().busySlots).toBe(1);
    expect(await runner.finishOvernight()).toBe(false);
    setStatusUnavailable(true);
    h.clock.advanceMs(expiresAt - h.clock.now().getTime());
    await stepPreparedClaims(runner);
    expect(lease().state).toBe('suspect');
    expect(runner.contributorStatus().busySlots).toBe(1);
    expect(await runner.finishOvernight()).toBe(false);

    setStatusUnavailable(false);
    await stepPreparedClaims(runner);
    expect(runner.contributorStatus().busySlots).toBe(0);
    h.clock.advanceMs(99);
    await stepPreparedClaims(runner);
    expect(await runner.finishOvernight()).toBe(false);
    h.clock.advanceMs(1);
    const signal = AbortSignal.timeout(8_000);
    await runner.run(signal, 10);
    expect(signal.aborted).toBe(false);
    const summary = await readEncryptedOvernightArchive(archivePath, key);
    expect(summary.counts).toEqual({ turnOutcomes: 0, failovers: 0 });
    expect(lease().state).toBe('suspect');
    expect(h.store.getTask(tenant, h.ids.a)).toMatchObject({ attempt: 0, state: 'claimed' });
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.quarantines).toContainEqual(
      expect.objectContaining({ assignmentId: lease().assignmentId }),
    );
  } finally {
    await runner.stop();
    await close();
  }
}, 60_000);

it('drains after the coordinator confirms planning is waiting for design approval', async () => {
  const h = await runnerHarness('memory', true);
  h.services.config.shared!.acceptedDesigns![0]!.enabled = false;
  const key = randomBytes(32);
  const archivePath = join(h.root, 'waiting-for-design.json');
  const runner = new SharedRunner(
    { ...h.config, maxConcurrent: 1 },
    {
      now: () => h.clock.now().getTime(),
      overnight: parseOvernightUpArgs(
        ['--overnight', '--idle-grace-ms', '500', '--archive-path', archivePath],
        { POSTBOX_OVERNIGHT_ARCHIVE_KEY: key.toString('base64') },
      ),
    },
  );
  try {
    await runner.step();
    expect(await runner.finishOvernight()).toBe(false);
    h.clock.advanceMs(499);
    await runner.step();
    expect(runner.contributorStatus().busySlots).toBe(0);
    expect(await runner.finishOvernight()).toBe(false);
    expect(
      runner.events.filter(
        ({ event, code }) => event === 'claim_rejected' && code === 'DESIGN_NOT_ACCEPTED',
      ),
    ).toHaveLength(2);
    h.clock.advanceMs(1);
    await runner.step();
    expect(await runner.finishOvernight()).toBe(true);
    const summary = await readEncryptedOvernightArchive(archivePath, key);
    expect(summary.counts).toEqual({ turnOutcomes: 0, failovers: 0 });
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments).toEqual([]);
  } finally {
    await runner.stop();
    await h.close();
  }
}, 30_000);

it('drains a turnkey planner after its authority lookup confirms there is no approved design', async () => {
  const { h, turnkey, config, close, planningAuthorityReplies } = await turnkeyFixture(true);
  h.services.config.shared!.acceptedDesigns![0]!.enabled = false;
  const key = randomBytes(32);
  const archivePath = join(h.root, 'turnkey-waiting-for-design.json');
  const runner = new SharedRunner(config, {
    now: () => h.clock.now().getTime(),
    turnkey,
    overnight: parseOvernightUpArgs(
      ['--overnight', '--idle-grace-ms', '500', '--archive-path', archivePath],
      { POSTBOX_OVERNIGHT_ARCHIVE_KEY: key.toString('hex') },
    ),
  });
  try {
    await runner.step();
    expect(await runner.finishOvernight()).toBe(false);
    h.clock.advanceMs(499);
    await runner.step();
    const approvalPending = {
      scopeId: config.scopeId,
      runId: h.runId,
      acceptedDesignReceiptId: null,
    };
    expect(planningAuthorityReplies).toEqual([approvalPending, approvalPending]);
    expect(runner.contributorStatus().busySlots).toBe(0);
    expect(await runner.finishOvernight()).toBe(false);
    await expect(lstat(archivePath)).rejects.toMatchObject({ code: 'ENOENT' });
    h.clock.advanceMs(1);
    await runner.step();
    expect(await runner.finishOvernight()).toBe(true);
    expect(planningAuthorityReplies).toEqual([approvalPending, approvalPending, approvalPending]);
    const summary = await readEncryptedOvernightArchive(archivePath, key);
    expect(summary.counts).toEqual({ turnOutcomes: 0, failovers: 0 });
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments).toEqual([]);
  } finally {
    await runner.stop();
    await close();
  }
}, 60_000);

it('archives accepted work after the shared runner drains and confirms idle', async () => {
  const h = await runnerHarness();
  const heldArtifact = h.holdArtifact();
  const key = randomBytes(32);
  const archivePath = join(dirname(h.config.credentialFile), 'overnight.json');
  const runner = new SharedRunner(
    { ...h.config, maxConcurrent: 1 },
    {
      now: () => h.clock.now().getTime(),
      overnight: parseOvernightUpArgs(
        ['--overnight', '--idle-grace-ms', '100', '--archive-path', archivePath],
        { POSTBOX_OVERNIGHT_ARCHIVE_KEY: key.toString('hex') },
      ),
    },
  );
  try {
    await runner.step();
    await heldArtifact.entered;
    expect(runner.contributorStatus().busySlots).toBe(1);
    await runner.step();
    h.clock.advanceMs(500);
    await runner.step();
    expect(await runner.finishOvernight()).toBe(false);
    await expect(lstat(archivePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const secondTask = h.publishFixtureWork('overnight-sibling');
    heldArtifact.release();
    await runner.settle();
    await runner.step();
    await runner.settle();
    await runner.step();
    expect(await runner.finishOvernight()).toBe(false);
    h.clock.advanceMs(99);
    await runner.step();
    expect(await runner.finishOvernight()).toBe(false);
    h.clock.advanceMs(1);
    const signal = AbortSignal.timeout(8_000);
    await runner.run(signal, 10);
    expect(signal.aborted).toBe(false);
    expect((await lstat(archivePath)).mode & 0o777).toBe(0o600);
    const summary = await readEncryptedOvernightArchive(archivePath, key);
    expect(summary.turnOutcomes).toHaveLength(2);
    expect(summary.turnOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: h.runId,
          taskId: h.ids.a,
          outcome: 'completed',
          attempt: 0,
        }),
        expect.objectContaining({
          runId: h.runId,
          taskId: secondTask,
          outcome: 'completed',
          attempt: 0,
        }),
      ]),
    );
    expect(JSON.stringify(summary)).not.toContain(tokens.contributor);
  } finally {
    heldArtifact.release();
    await runner.stop();
    await h.close();
  }
}, 30_000);

it('archives only structured metadata on human-blocked polls and rejects unauthenticated reads', async () => {
  const h = await runnerHarness();
  const clock = new FakeClock();
  const key = randomBytes(32);
  const parent = dirname(h.config.credentialFile);
  const archivePath = join(parent, 'overnight.json');
  const controller = new OvernightLifecycleController({
    enabled: true,
    idleGraceMs: 100,
    archivePath,
    archiveKeyEnv: 'CUSTOM_ARCHIVE_KEY',
    env: { CUSTOM_ARCHIVE_KEY: key.toString('base64'), CUSTOM_SECRET: 'private-value' },
    clock,
  });
  try {
    expect(controller.observePoll({ activeLeases: 1, status: 'needs_human' })).toBe(false);
    expect(controller.observePoll({ activeLeases: 0, status: 'waiting_on_github_author' })).toBe(
      false,
    );
    clock.advanceMs(100);
    expect(controller.observePoll({ activeLeases: 0, status: 'unavailable' })).toBe(false);
    expect(controller.observePoll({ activeLeases: 0, status: 'needs-author' })).toBe(false);
    clock.advanceMs(100);
    expect(controller.observePoll({ activeLeases: 0, status: 'waiting_on_operator_triage' })).toBe(
      true,
    );
    const commitSha = 'a'.repeat(40);
    const reviewedSha = 'b'.repeat(40);
    const failover = {
      fromProvider: 'claude-code',
      toProvider: 'codex',
      resetsAt: clock.now().toISOString(),
    };
    const turn = {
      outcome: 'completed' as const,
      commitSha,
      reviewedSha,
      taskId: 'private-value',
      authorization: 'Bearer fixture',
      config: { credentialFile: h.config.credentialFile },
    };
    const envelope = await controller.finish({ turnOutcomes: [turn], failoverEvents: [failover] });
    expect(envelope).toMatchObject({ version: 1, algorithm: 'aes-256-gcm' });
    expect(Buffer.from(envelope.ivBase64, 'base64')).toHaveLength(12);
    expect(Buffer.from(envelope.authTagBase64, 'base64')).toHaveLength(16);
    const summary = await readEncryptedOvernightArchive(archivePath, key);
    expect(summary.turnOutcomes).toEqual([{ outcome: 'completed', commitSha, reviewedSha }]);
    expect(summary.failoverEvents).toEqual([failover]);
    const link = join(parent, 'archive-link.json');
    await symlink(archivePath, link);
    await expect(readEncryptedOvernightArchive(link, key)).rejects.toThrow(/symlink/);
    await expect(readEncryptedOvernightArchive(archivePath, randomBytes(32))).rejects.toThrow();
    const tampered = JSON.parse(await readFile(archivePath, 'utf8')) as OvernightArchiveEnvelope;
    const tag = Buffer.from(tampered.authTagBase64, 'base64');
    tag[0] = tag[0]! ^ 1;
    tampered.authTagBase64 = tag.toString('base64');
    await writeFile(archivePath, JSON.stringify(tampered));
    await expect(readEncryptedOvernightArchive(archivePath, key)).rejects.toThrow();
  } finally {
    await h.close();
  }
});
