import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { SharedRunner } from '../../src/adapters/shared-runner';
import type { TurnkeyProviderDriver } from '../../src/adapters/shared-runner';
import { WorktreeSlotPool } from '../../src/adapters/worktree-slots';
import type { WorktreeSlot } from '../../src/adapters/worktree-slots';
import { createRunnerEventHandler, heldTurns } from '../../src/cli/postbox';
import { runnerHarness, coordinatorProxy } from '../helpers/shared-026.runner';
import { hash, tenant, tokens, envelope } from '../helpers/shared-026';
import type { Assignment } from '../helpers/shared-026.coordination';

const exec = promisify(execFile);

function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return await predicate();
}

async function setupTurnkeyRepo(root: string) {
  const remoteDir = join(root, 'remote.git');
  const seedDir = join(root, 'seed');
  const postboxHome = join(root, 'postbox-home');
  await mkdir(remoteDir);
  await mkdir(seedDir);
  await mkdir(postboxHome);
  await exec('/usr/bin/git', ['init', '--bare', remoteDir]);
  await exec('/usr/bin/git', ['init', '-b', 'main', seedDir]);
  await exec('/usr/bin/git', ['config', 'user.email', 'test@example.com'], { cwd: seedDir });
  await exec('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: seedDir });
  await writeFile(join(seedDir, 'README.md'), 'seed\n');
  await exec('/usr/bin/git', ['add', 'README.md'], { cwd: seedDir });
  await exec('/usr/bin/git', ['commit', '-m', 'init'], { cwd: seedDir });
  await exec('/usr/bin/git', ['remote', 'add', 'origin', remoteDir], { cwd: seedDir });
  await exec('/usr/bin/git', ['push', 'origin', 'main'], { cwd: seedDir });
  const baseSha = (
    await exec('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: seedDir })
  ).stdout.trim();
  return { remoteDir, postboxHome, baseSha };
}

async function holdIndependentReviewSlot(
  postboxHome: string,
  remoteDir: string,
  runId: string,
): Promise<{ reviewPool: WorktreeSlotPool; reviewSlot: WorktreeSlot; reviewHead: string }> {
  const reviewPool = new WorktreeSlotPool({ postboxHome, maxSlots: 2 });
  await reviewPool.prepareRun({
    tenantId: tenant,
    runId,
    repoScope: 'owner/repo',
    remoteUrl: remoteDir,
    baseBranch: 'main',
  });
  const workSlot = await reviewPool.claimWork({
    tenantId: tenant,
    runId,
    taskId: 'independent-review-task',
    attempt: 0,
  });
  await writeFile(join(workSlot.path, 'review-target.txt'), 'review fixture\n');
  await exec(
    '/usr/bin/git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'review-target.txt'],
    { cwd: workSlot.path },
  );
  await exec(
    '/usr/bin/git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'review commit'],
    { cwd: workSlot.path },
  );
  const reviewHead = (
    await exec('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: workSlot.path })
  ).stdout.trim();
  await reviewPool.completeWork(workSlot);
  const reviewSlot = await reviewPool.claimReview({
    tenantId: tenant,
    runId,
    taskId: 'independent-review-task',
    attempt: 0,
  });
  expect(reviewSlot.path.endsWith('slot-1')).toBe(true);
  return { reviewPool, reviewSlot, reviewHead };
}

async function spawnDetachedLeaderWithDescendant(options: {
  cwd: string;
  descendantMs: number;
  gateFile: string;
  recordProcess?: (pid: 'starting' | number | undefined) => void;
  spawnedDescendants: Array<{ pgid: number; gateFile: string }>;
}): Promise<{ leaderPid: number; descendantPid: number; aliveAtExit: boolean }> {
  const { cwd, descendantMs, gateFile, recordProcess, spawnedDescendants } = options;
  recordProcess?.('starting');
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(
      `const fs = require('node:fs');
       const end = Date.now() + ${descendantMs};
       const tick = () => {
         if (!fs.existsSync(${JSON.stringify(gateFile)}) || Date.now() >= end) process.exit(0);
         setTimeout(tick, 15);
       };
       tick();`,
    )}], { stdio: 'ignore', detached: false });
    process.stdout.write(String(child.pid) + '\\n');
    process.exit(0);
  `;
  const leader = spawn(process.execPath, ['-e', script], {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const leaderPid = leader.pid!;
  spawnedDescendants.push({ pgid: leaderPid, gateFile });
  recordProcess?.(leaderPid);
  let stdout = '';
  leader.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  const [code] = await once(leader, 'close');
  expect(code).toBe(0);
  const aliveAtExit = processGroupAlive(leaderPid);
  const descendantPid = Number(stdout.trim());
  expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
  return { leaderPid, descendantPid, aliveAtExit };
}

interface ObservationFixtureOptions {
  withReviewSlot?: boolean;
  onTurn?: (context: {
    turnIndex: number;
    cwd: string;
    isObservation: boolean;
    recordProcess?: (pid: 'starting' | number | undefined) => void;
    createGate: (label: string) => Promise<string>;
    spawnedDescendants: Array<{ pgid: number; gateFile: string }>;
  }) => Promise<{ kind: 'completed'; sessionId: string; outcome: Record<string, unknown> }>;
  onIntercept?: (
    reqPath: string,
    body: Record<string, unknown>,
  ) => Promise<{ status: number; body: Record<string, unknown> } | null>;
}

async function setupObservationFixture(options: ObservationFixtureOptions) {
  const h = await runnerHarness('memory', true);
  const { remoteDir, postboxHome, baseSha } = await setupTurnkeyRepo(h.root);
  const spawnedDescendants: Array<{ pgid: number; gateFile: string }> = [];
  const gateFiles = new Set<string>();
  let gateSeq = 0;
  async function createGate(label: string): Promise<string> {
    const file = join(h.root, `gate-${label}-${++gateSeq}`);
    await writeFile(file, 'hold');
    gateFiles.add(file);
    return file;
  }
  const ackedChildMessageIds: string[] = [];
  const ackRequests: Array<{ messageIds: string[]; at: number }> = [];
  const changeRequests: Array<{ body: Record<string, unknown>; at: number }> = [];
  const renewRequests: Array<Record<string, unknown>> = [];
  const providerCalls: Array<{ isObservation: boolean; cwd: string; at: number }> = [];
  let statusCalls = 0;

  let reviewState:
    { reviewPool: WorktreeSlotPool; reviewSlot: WorktreeSlot; reviewHead: string } | undefined;
  if (options.withReviewSlot !== false) {
    reviewState = await holdIndependentReviewSlot(postboxHome, remoteDir, h.runId);
  }

  const proxy = await coordinatorProxy(h, async (reqPath, body, response) => {
    if (options.onIntercept) {
      const override = await options.onIntercept(reqPath, body);
      if (override) {
        response.writeHead(override.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(override.body));
        return true;
      }
    }
    if (reqPath === '/v1/shared/git-state') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          run: { baseBranch: 'main', baseSha },
          previousReviewedSha: null,
          previousEvidence: null,
        }),
      );
      return true;
    }
    if (reqPath === '/v1/shared/run-charter') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ runId: h.runId, charter: null }));
      return true;
    }
    if (reqPath === '/v1/shared/status') {
      statusCalls += 1;
      return false;
    }
    if (reqPath === '/v1/shared/leases/renew') {
      renewRequests.push(body);
      return false;
    }
    if (reqPath === '/v1/shared/plans') {
      const metadata = h.store.getSharedRun(tenant, h.runId)!;
      const run = h.store.getCrewRun(tenant, h.runId)!;
      metadata.planningState = 'planned';
      metadata.projection = metadata.projection ?? {
        parentIssueNumber: 42,
        tasks: {},
        intents: [],
      };
      h.store.putSharedRun(metadata);
      h.store.updateCrewRun({
        ...run,
        state: 'executing',
        updatedAt: h.clock.now().toISOString(),
      });
      const status = await h.request(
        'status',
        {
          contractVersion: '1.0',
          correlationId: 'plan-init',
          runId: h.runId,
          sessionId: body.sessionId,
          generation: body.generation,
        },
        tokens.contributor,
      );
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status.body));
      return true;
    }
    if (reqPath === '/v1/shared/changes/request') {
      changeRequests.push({ body, at: Date.now() });
      return false;
    }
    if (reqPath === '/v1/shared/inbox/ack') {
      const ids = Array.isArray(body.messageIds) ? (body.messageIds as string[]) : [];
      ackRequests.push({ messageIds: ids, at: Date.now() });
      for (const id of ids) {
        if (id.includes('child') || !ackedChildMessageIds.includes(id)) {
          ackedChildMessageIds.push(id);
        }
      }
      return false;
    }
    return false;
  });

  const driver: TurnkeyProviderDriver = {
    id: 'codex',
    detect: async () => process.execPath,
    classifyQuotaError: () => null,
    executeTurn: async (turn) => {
      const isObservation = turn.allowNoAction === true;
      const turnIndex = providerCalls.length;
      providerCalls.push({ isObservation, cwd: turn.cwd, at: Date.now() });
      if (!isObservation) {
        return { kind: 'completed', sessionId: 'planner-init', outcome: h.proposal };
      }
      if (options.onTurn) {
        return options.onTurn({
          turnIndex,
          cwd: turn.cwd,
          isObservation,
          recordProcess: turn.recordProcess,
          createGate,
          spawnedDescendants,
        });
      }
      return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
    },
  };

  const runner = new SharedRunner(
    {
      ...h.config,
      maxConcurrent: 2,
      coordinatorUrl: proxy.url,
      profiles: [{ ...h.config.profiles[0]!, provider: 'codex' }],
    },
    {
      now: () => h.clock.now().getTime(),
      turnkey: {
        postboxHome,
        repoScope: 'owner/repo',
        remoteUrl: remoteDir,
        baseBranch: 'main',
        driver,
      },
    },
  );

  // Initial planning turn.
  await runner.step();
  await runner.settle();
  await runner.step();
  expect(providerCalls).toHaveLength(1);

  async function publishChildSuccess(taskKey: string, reqId: string) {
    const taskId = await h.publishFixtureWork(taskKey);
    const invites = await h.inbox('b', 'worker');
    const invite = invites.find((i) => i.kind === 'work_available' && i.taskId === taskId)!;
    const claimed = await h.claim('b', invite, `claim-${reqId}`);
    const assignment = claimed.body as unknown as Assignment;
    const raw = await h.outcomeInput(assignment, reqId);
    const res = await h.request(
      'outcome',
      {
        ...raw,
        artifacts: raw.artifacts.map((a) => ({ ...a, shareWithTaskIds: [taskId] })),
      },
      tokens.other,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { taskId, assignment };
  }

  async function publishChildFailure(taskKey: string, note: string, reqId: string) {
    const taskId = await h.publishFixtureWork(taskKey);
    const invites = await h.inbox('b', 'worker');
    const invite = invites.find((i) => i.kind === 'work_available' && i.taskId === taskId)!;
    const claimed = await h.claim('b', invite, `claim-${reqId}`);
    const assignment = claimed.body as unknown as Assignment;
    const res = await h.request(
      'outcome',
      {
        ...envelope(reqId),
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
        taskId: assignment.taskId,
        assignmentId: assignment.assignmentId,
        attempt: assignment.attempt,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        outcome: 'failed',
        evidenceDigest: hash(note),
        note,
      },
      tokens.other,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { taskId, assignment };
  }

  async function listLeases(): Promise<string[]> {
    const root = join(postboxHome, 'worktrees', 'owner', 'repo');
    const entries = await readdir(root).catch(() => []);
    return entries.filter((name) => name.endsWith('.lease')).sort();
  }

  async function verifyReviewSlotUntouched() {
    if (!reviewState) return;
    const { reviewSlot, reviewHead } = reviewState;
    expect(
      (await exec('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: reviewSlot.path })).stdout.trim(),
    ).toBe(reviewHead);
    expect(
      (
        await exec('/usr/bin/git', ['status', '--porcelain'], { cwd: reviewSlot.path })
      ).stdout.trim(),
    ).toBe('');
    expect(await readFile(join(reviewSlot.path, 'review-target.txt'), 'utf8')).toBe(
      'review fixture\n',
    );
  }

  async function close() {
    await runner.stop();
    for (const gateFile of gateFiles) {
      await unlink(gateFile).catch(() => {});
    }
    const unsettled: number[] = [];
    for (const { pgid } of spawnedDescendants) {
      if (!(await waitFor(() => !processGroupAlive(pgid), 5_000))) {
        unsettled.push(pgid);
      }
    }
    if (reviewState) {
      await reviewState.reviewPool.release(reviewState.reviewSlot).catch(() => {});
    }
    await proxy.close();
    await h.close();
    if (unsettled.length > 0) {
      throw new Error(
        `Fixture descendant(s) did not self-exit after gate release: ${unsettled.join(', ')}`,
      );
    }
  }

  return {
    h,
    runner,
    postboxHome,
    remoteDir,
    createGate,
    spawnedDescendants,
    providerCalls,
    ackRequests,
    changeRequests,
    renewRequests,
    getStatusCalls: () => statusCalls,
    reviewState,
    publishChildSuccess,
    publishChildFailure,
    listLeases,
    verifyReviewSlotUntouched,
    close,
  };
}

describe.skipIf(process.platform === 'win32')(
  'turnkey planner child observation slot release on transient settlement',
  () => {
    it('settles a real detached POSIX transient descendant across 19 notices in a two-slot pool without stale slots or affecting review slot 1', async () => {
      const aliveAtLeaderExit: boolean[] = [];
      const ctx = await setupObservationFixture({
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          const gateFile = await createGate('transient');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 150,
            gateFile,
            recordProcess,
            spawnedDescendants,
          });
          aliveAtLeaderExit.push(spawned.aliveAtExit);
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        for (let i = 1; i <= 19; i += 1) {
          await ctx.publishChildSuccess(`transient-${i}`, `transient-ok-${i}`);
          await ctx.runner.step();
          await ctx.runner.settle();
        }

        const observed = ctx.runner.events.filter((e) => e.event === 'child_results_observed');
        const rejected = ctx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toEqual([]);
        expect(observed).toHaveLength(19);
        expect(new Set(observed.flatMap((e) => e.messageIds as string[])).size).toBe(19);
        // 1 initial planning turn + exactly 1 call per handled notice.
        expect(ctx.providerCalls).toHaveLength(20);
        expect(
          ctx.providerCalls.filter((c) => c.isObservation).every((c) => c.cwd.endsWith('slot-2')),
        ).toBe(true);
        // Confirm detached descendants outlived leader close.
        expect(aliveAtLeaderExit).toHaveLength(19);
        expect(aliveAtLeaderExit.every(Boolean)).toBe(true);
        // Only slot-1 (independent review) lease remains; no stale slot-2 left behind.
        expect(await ctx.listLeases()).toEqual(['.slot-1.lease']);
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await ctx.close();
      }
    }, 60_000);

    it('clean control: processes 19 notices with no lingering descendant in a two-slot pool', async () => {
      const ctx = await setupObservationFixture({
        onTurn: async () => {
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        for (let i = 1; i <= 19; i += 1) {
          await ctx.publishChildSuccess(`clean-${i}`, `clean-ok-${i}`);
          await ctx.runner.step();
          await ctx.runner.settle();
        }

        const observed = ctx.runner.events.filter((e) => e.event === 'child_results_observed');
        expect(
          ctx.runner.events.filter((e) => e.event === 'provider_child_results_rejected'),
        ).toEqual([]);
        expect(observed).toHaveLength(19);
        expect(new Set(observed.flatMap((e) => e.messageIds as string[])).size).toBe(19);
        expect(ctx.providerCalls).toHaveLength(20);
        expect(
          ctx.providerCalls.filter((c) => c.isObservation).every((c) => c.cwd.endsWith('slot-2')),
        ).toBe(true);
        expect(await ctx.listLeases()).toEqual(['.slot-1.lease']);
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await ctx.close();
      }
    }, 60_000);

    it('does not ack or submit change_request before settlement completes for no_action or request_change, and honors lease renewal while settling', async () => {
      // --- no_action ---
      let noActionGate = '';
      let noActionLeaderPid = 0;
      const noActionCtx = await setupObservationFixture({
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          noActionGate = await createGate('noaction');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 10_000,
            gateFile: noActionGate,
            recordProcess,
            spawnedDescendants,
          });
          noActionLeaderPid = spawned.leaderPid;
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await noActionCtx.publishChildSuccess('gate-noaction', 'gate-noaction-ok');
        const acksBefore = noActionCtx.ackRequests.length;
        await noActionCtx.runner.step();
        await waitFor(() => noActionCtx.providerCalls.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 150));

        // Descendant is still alive -> MUST NOT ack early, MUST retain slot-2 lease.
        expect(processGroupAlive(noActionLeaderPid)).toBe(true);
        expect(noActionCtx.ackRequests.length).toBe(acksBefore);
        expect(
          noActionCtx.runner.events.filter((e) => e.event === 'child_results_observed'),
        ).toHaveLength(0);
        expect(await noActionCtx.listLeases()).toEqual(['.slot-1.lease', '.slot-2.lease']);

        // Honor lease renewal while settling.
        const renewsBefore = noActionCtx.renewRequests.length;
        noActionCtx.h.clock.advanceMs(30_000);
        await noActionCtx.runner.step();
        expect(noActionCtx.renewRequests.length).toBeGreaterThan(renewsBefore);
        expect(noActionCtx.runner.events.some((e) => e.event === 'renewed')).toBe(true);

        // Still no early ack while descendant lives.
        expect(noActionCtx.ackRequests.length).toBe(acksBefore);

        // Allow descendant to exit cleanly -> normal guarded release completes and acks.
        await unlink(noActionGate);
        expect(await waitFor(() => !processGroupAlive(noActionLeaderPid))).toBe(true);
        await noActionCtx.runner.settle();

        expect(
          noActionCtx.runner.events.filter((e) => e.event === 'child_results_observed'),
        ).toHaveLength(1);
        expect(noActionCtx.ackRequests.length).toBe(acksBefore + 1);
        expect(noActionCtx.providerCalls).toHaveLength(2);
        expect(await noActionCtx.listLeases()).toEqual(['.slot-1.lease']);
        await noActionCtx.verifyReviewSlotUntouched();
      } finally {
        await unlink(noActionGate).catch(() => {});
        await noActionCtx.close();
      }

      // --- request_change ---
      let changeGate = '';
      let changeLeaderPid = 0;
      const changeCtx = await setupObservationFixture({
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          changeGate = await createGate('change');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 10_000,
            gateFile: changeGate,
            recordProcess,
            spawnedDescendants,
          });
          changeLeaderPid = spawned.leaderPid;
          return {
            kind: 'completed',
            sessionId: 'planner-obs',
            outcome: {
              action: 'request_change',
              classification: 'in_scope_prerequisite',
              reason: 'Install missing package foo-lib before retrying task',
            },
          };
        },
      });
      try {
        await changeCtx.publishChildFailure(
          'gate-change',
          'cannot find module foo-lib',
          'gate-change-fail',
        );
        const acksBefore = changeCtx.ackRequests.length;
        await changeCtx.runner.step();
        await waitFor(() => changeCtx.providerCalls.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 150));

        // Descendant still alive -> NO change_request and NO ack yet.
        expect(processGroupAlive(changeLeaderPid)).toBe(true);
        expect(changeCtx.changeRequests).toHaveLength(0);
        expect(changeCtx.ackRequests.length).toBe(acksBefore);
        expect(await changeCtx.listLeases()).toEqual(['.slot-1.lease', '.slot-2.lease']);

        await unlink(changeGate);
        expect(await waitFor(() => !processGroupAlive(changeLeaderPid))).toBe(true);
        await changeCtx.runner.settle();

        expect(changeCtx.changeRequests).toHaveLength(1);
        expect(changeCtx.ackRequests.length).toBe(acksBefore + 1);
        expect(
          changeCtx.runner.events.filter(
            (e) => e.event === 'child_results_observed' && e.action === 'request_change',
          ),
        ).toHaveLength(1);
        expect(changeCtx.providerCalls).toHaveLength(2);
        expect(await changeCtx.listLeases()).toEqual(['.slot-1.lease']);
        await changeCtx.verifyReviewSlotUntouched();
      } finally {
        await unlink(changeGate).catch(() => {});
        await changeCtx.close();
      }
    }, 30_000);

    it('fails closed on persistent non-settlement without false ack, reinvocation, force removal, or endless renewals', async () => {
      let persistentLeaderPid = 0;
      const ctx = await setupObservationFixture({
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          const gateFile = await createGate('persistent');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 10_000,
            gateFile,
            recordProcess,
            spawnedDescendants,
          });
          persistentLeaderPid = spawned.leaderPid;
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await ctx.publishChildSuccess('never-settles', 'never-settles-ok');
        const acksBefore = ctx.ackRequests.length;
        await ctx.runner.step();
        await ctx.runner.settle();

        // Descendant is STILL alive; slot-2 MUST NOT have been force-removed.
        expect(processGroupAlive(persistentLeaderPid)).toBe(true);
        expect(await ctx.listLeases()).toEqual(['.slot-1.lease', '.slot-2.lease']);
        expect(ctx.ackRequests.length).toBe(acksBefore);
        expect(ctx.changeRequests).toHaveLength(0);
        expect(ctx.providerCalls).toHaveLength(2);
        expect(ctx.runner.events.filter((e) => e.event === 'child_results_observed')).toHaveLength(
          0,
        );

        const rejected = ctx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'SLOT_RELEASE_UNSETTLED',
          phase: 'slot_release',
          guard: 'provider_unsettled',
        });
        expect(rejected[0]!.code).not.toBe('INVALID_OBSERVATION_RESPONSE');

        // Subsequent steps MUST NOT silently renew endlessly or reinvoke the provider.
        const renewsAfterFail = ctx.renewRequests.length;
        ctx.h.clock.advanceMs(30_000);
        await ctx.runner.step();
        await ctx.runner.settle();
        expect(ctx.renewRequests.length).toBe(renewsAfterFail);
        expect(ctx.providerCalls).toHaveLength(2);
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await ctx.close();
      }
    }, 20_000);

    it('fails closed immediately on stale ownership without transient retry', async () => {
      const ctx = await setupObservationFixture({
        onTurn: async ({ cwd }) => {
          const leasePath = join(cwd, '..', '.slot-2.lease');
          const lease = JSON.parse(await readFile(leasePath, 'utf8')) as Record<string, unknown>;
          await writeFile(
            leasePath,
            JSON.stringify({
              ...lease,
              ownerPid: 1,
              leaseId: '00000000-0000-4000-8000-000000000001',
            }),
          );
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await ctx.publishChildSuccess('stale-lease', 'stale-lease-ok');
        const acksBefore = ctx.ackRequests.length;
        const startedAt = Date.now();
        await ctx.runner.step();
        await ctx.runner.settle();
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(2_000);
        expect(ctx.ackRequests.length).toBe(acksBefore);
        expect(ctx.changeRequests).toHaveLength(0);
        expect(ctx.providerCalls).toHaveLength(2);
        const rejected = ctx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'SLOT_RELEASE_STALE',
          phase: 'slot_release',
          guard: 'stale_lease',
        });
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await ctx.close();
      }
    }, 15_000);

    it('fails closed immediately on non-stale release failure without leaking paths or raw error messages', async () => {
      const secretPath = '/secret/escaped/gitdir';
      const ctx = await setupObservationFixture({
        onTurn: async ({ cwd }) => {
          await writeFile(join(cwd, '.git'), `gitdir: ${secretPath}\n`);
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await ctx.publishChildSuccess('release-err', 'release-err-ok');
        const acksBefore = ctx.ackRequests.length;
        const startedAt = Date.now();
        await ctx.runner.step();
        await ctx.runner.settle();
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(2_000);
        expect(ctx.ackRequests.length).toBe(acksBefore);
        expect(ctx.providerCalls).toHaveLength(2);
        const rejected = ctx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'SLOT_RELEASE_FAILED',
          phase: 'slot_release',
          guard: 'release_error',
        });
        expect(JSON.stringify(rejected[0])).not.toContain(secretPath);
        expect(JSON.stringify(rejected[0])).not.toContain('escaped');
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await ctx.close();
      }
    }, 15_000);

    it('aborts settlement promptly on stop() and lease expiry without false ack', async () => {
      // --- stop() cancellation ---
      let stopLeaderPid = 0;
      const stopCtx = await setupObservationFixture({
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          const gateFile = await createGate('stop');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 10_000,
            gateFile,
            recordProcess,
            spawnedDescendants,
          });
          stopLeaderPid = spawned.leaderPid;
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await stopCtx.publishChildSuccess('stop-cancel', 'stop-cancel-ok');
        const acksBefore = stopCtx.ackRequests.length;
        await stopCtx.runner.step();
        await waitFor(() => stopCtx.providerCalls.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(processGroupAlive(stopLeaderPid)).toBe(true);

        const stopStartedAt = Date.now();
        await stopCtx.runner.stop();
        expect(Date.now() - stopStartedAt).toBeLessThan(2_000);

        expect(stopCtx.ackRequests.length).toBe(acksBefore);
        const rejected = stopCtx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'SLOT_RELEASE_CANCELLED',
          phase: 'slot_release',
          guard: 'cancelled',
        });
      } finally {
        await stopCtx.close();
      }

      // --- lease expiry during settlement ---
      let expLeaderPid = 0;
      const expCtx = await setupObservationFixture({
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          const gateFile = await createGate('expiry');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 10_000,
            gateFile,
            recordProcess,
            spawnedDescendants,
          });
          expLeaderPid = spawned.leaderPid;
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await expCtx.publishChildSuccess('lease-expire', 'lease-expire-ok');
        const acksBefore = expCtx.ackRequests.length;
        await expCtx.runner.step();
        await waitFor(() => expCtx.providerCalls.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(processGroupAlive(expLeaderPid)).toBe(true);

        const expireStartedAt = Date.now();
        expCtx.h.clock.advanceMs(120_000);
        await expCtx.runner.settle();
        expect(Date.now() - expireStartedAt).toBeLessThan(2_000);

        expect(expCtx.ackRequests.length).toBe(acksBefore);
        const rejected = expCtx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'SLOT_RELEASE_CANCELLED',
          phase: 'slot_release',
          guard: 'lease_expired',
        });
      } finally {
        await expCtx.close();
      }
    }, 20_000);

    it('keeps malformed observation responses suppressed as INVALID_OBSERVATION_RESPONSE with distinct phase/guard', async () => {
      const ctx = await setupObservationFixture({
        onTurn: async ({ turnIndex }) => {
          if (turnIndex === 1) {
            return {
              kind: 'completed',
              sessionId: 'planner-obs',
              outcome: { action: 'bogus', secret: 'PROVIDER_SECRET_VALUE' },
            };
          }
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await ctx.publishChildSuccess('bad-obs', 'bad-obs-ok');
        const acksBefore = ctx.ackRequests.length;
        await ctx.runner.step();
        await ctx.runner.settle();

        expect(ctx.ackRequests.length).toBe(acksBefore);
        const rejected = ctx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'INVALID_OBSERVATION_RESPONSE',
          phase: 'observation_response',
          guard: 'invalid_response',
        });
        expect(JSON.stringify(rejected[0])).not.toContain('PROVIDER_SECRET_VALUE');
        expect(JSON.stringify(rejected[0])).not.toContain('bogus');

        // Subsequent distinct notice still runs cleanly and slot-2 is released.
        await ctx.publishChildSuccess('good-after-bad', 'good-after-bad-ok');
        await ctx.runner.step();
        await ctx.runner.settle();
        expect(ctx.runner.events.filter((e) => e.event === 'child_results_observed')).toHaveLength(
          1,
        );
        expect(await ctx.listLeases()).toEqual(['.slot-1.lease']);
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await ctx.close();
      }
    }, 20_000);
    it('fails closed when lease is fenced during settlement before reporting or acking', async () => {
      let fenceGate = '';
      let fenceLeaderPid = 0;
      let fencedOnStatus = false;
      const ctx = await setupObservationFixture({
        onIntercept: async (reqPath, body) => {
          if (!fencedOnStatus || reqPath !== '/v1/shared/status') return null;
          return {
            status: 200,
            body: {
              runId: String(body.runId),
              scopeId: tenant,
              state: 'executing',
              revision: 1,
              tasks: [],
              leases: [],
            },
          };
        },
        onTurn: async ({ cwd, recordProcess, createGate, spawnedDescendants }) => {
          fenceGate = await createGate('fence');
          const spawned = await spawnDetachedLeaderWithDescendant({
            cwd,
            descendantMs: 10_000,
            gateFile: fenceGate,
            recordProcess,
            spawnedDescendants,
          });
          fenceLeaderPid = spawned.leaderPid;
          return { kind: 'completed', sessionId: 'planner-obs', outcome: { action: 'no_action' } };
        },
      });
      try {
        await ctx.publishChildSuccess('fenced-settle', 'fenced-settle-ok');
        const acksBefore = ctx.ackRequests.length;
        await ctx.runner.step();
        await waitFor(() => ctx.providerCalls.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(processGroupAlive(fenceLeaderPid)).toBe(true);

        // Coordinator fences the lease right as the transient descendant exits.
        fencedOnStatus = true;
        await unlink(fenceGate);
        expect(await waitFor(() => !processGroupAlive(fenceLeaderPid))).toBe(true);
        await ctx.runner.settle();

        // Normal release cleaned up slot-2, but authority check failed closed with NO ack/change.
        expect(await ctx.listLeases()).toEqual(['.slot-1.lease']);
        expect(ctx.ackRequests.length).toBe(acksBefore);
        expect(ctx.changeRequests).toHaveLength(0);
        expect(ctx.runner.events.filter((e) => e.event === 'child_results_observed')).toHaveLength(
          0,
        );
        const rejected = ctx.runner.events.filter(
          (e) => e.event === 'provider_child_results_rejected',
        );
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          code: 'SLOT_RELEASE_CANCELLED',
          phase: 'slot_release',
          guard: 'fenced',
        });
        await ctx.verifyReviewSlotUntouched();
      } finally {
        await unlink(fenceGate).catch(() => {});
        await ctx.close();
      }
    }, 20_000);

    it('surfaces safe bounded child-observation diagnostics through CLI onEvent and updates heldTurns', () => {
      const lines: string[] = [];
      const turns = heldTurns();
      const onEvent = createRunnerEventHandler(
        {
          write: (chunk: string) => {
            lines.push(chunk);
            return true;
          },
        },
        turns,
      );

      onEvent({ event: 'claimed', assignmentId: 'assign-slot', kind: 'planning' });
      expect(turns.active(1)).toBe(1);
      onEvent({
        event: 'provider_child_results_rejected',
        assignmentId: 'assign-slot',
        code: 'SLOT_RELEASE_UNSETTLED',
        phase: 'slot_release',
        guard: 'provider_unsettled',
        reason: 'SECRET_RAW_ERROR /private/path token=sk-123',
      });
      expect(turns.active(1)).toBe(0);

      onEvent({ event: 'claimed', assignmentId: 'assign-obs', kind: 'planning' });
      expect(turns.active(1)).toBe(1);
      onEvent({
        event: 'provider_child_results_rejected',
        assignmentId: 'assign-obs',
        code: 'INVALID_OBSERVATION_RESPONSE',
        phase: 'observation_response',
        guard: 'invalid_response',
        reason: 'PROVIDER_OUTPUT_LEAK',
      });
      // Malformed observation keeps planning turn active for subsequent notices.
      expect(turns.active(1)).toBe(1);

      // Unknown/untrusted diagnostic fields are strictly stripped.
      onEvent({
        event: 'provider_child_results_rejected',
        assignmentId: 'bad /secret/path',
        code: 'RAW_EXCEPTION /tmp/secret',
        phase: '/etc/passwd',
        guard: 'token=sk-leak',
      });

      expect(lines).toEqual([
        'Child observation rejected (assign-slot): SLOT_RELEASE_UNSETTLED phase=slot_release guard=provider_unsettled.\n',
        'Child observation rejected (assign-obs): INVALID_OBSERVATION_RESPONSE phase=observation_response guard=invalid_response.\n',
        'Child observation rejected.\n',
      ]);
    });
  },
);
