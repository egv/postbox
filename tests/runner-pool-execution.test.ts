import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import { expect, it, vi } from 'vitest';
import { ClaudeCodeDriver } from '../src/adapters/providers/claude-code';
import { validatedOutcome } from '../src/adapters/providers/runtime';
import type { ProviderDriver } from '../src/adapters/providers/types';
import {
  candidateReceiptPath,
  preserveCandidateArtifact,
} from '../src/adapters/candidate-preservation';
import { WorktreeSlotPool } from '../src/adapters/worktree-slots';
import {
  SharedRunner,
  collectSourceManifest,
  type RunnerConfiguration,
  type TurnkeyRunnerOptions,
} from '../src/adapters/shared-runner';
import { createPoolBridge } from '../src/cli/pool-mcp';
import { poolInviteContract } from '../src/contracts/runner-pool';
import { sharedDefinition } from '../src/contracts/shared';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { PoolInvitesService } from '../src/services/pool-invites';
import { canonicalCrewPayload } from '../src/store/store';
import { coordinationHarness } from './helpers/shared-026.coordination';
import { envelope, hash, tenant, tokens } from './helpers/shared-026';

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (
    await execute(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
      { cwd, shell: false },
    )
  ).stdout.trim();
}

async function fixture(planning = false) {
  const h = await coordinationHarness('memory', planning);
  const repository = join(h.root, 'FleetOS');
  const remoteUrl = join(h.root, 'remote.git');
  await mkdir(repository);
  await git(repository, 'init', '-b', 'main');
  await writeFile(join(repository, 'tracked.txt'), 'original\n');
  await git(repository, 'add', '.');
  await git(repository, 'commit', '-m', 'Initial version');
  await git(h.root, 'clone', '--bare', repository, remoteUrl);

  const artifacts = new Map<string, Buffer | string>();
  const server = createServer((request, response) => {
    const value = artifacts.get(decodeURI(request.url ?? ''));
    response.statusCode = value === undefined ? 404 : 200;
    response.end(value);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing artifact listener');
  const origin = `http://127.0.0.1:${address.port}`;
  h.services.config.shared!.artifactOrigins!.push(origin);
  const publishArtifacts: NonNullable<TurnkeyRunnerOptions['publishArtifacts']> = async (
    source,
  ) => {
    const prefix = `/work/${source.reviewedSha}`;
    for (const [path, content] of source.files) artifacts.set(`${prefix}/${path}`, content);
    artifacts.set(`${prefix}/manifest.json`, source.manifest);
    artifacts.set(`${prefix}/evidence.json`, source.evidence);
    return {
      sourceUri: `${origin}${prefix}/manifest.json`,
      evidenceUri: `${origin}${prefix}/evidence.json`,
    };
  };

  const app = buildApp(h.services);
  let unavailableQuotaResponses = 0;
  let rejectReview = false;
  let lostReviewResponses = 0;
  let unavailableConfirmation = false;
  app.addHook('onRequest', async (request, reply) => {
    if (request.url === '/v1/shared/quota-release' && unavailableQuotaResponses > 0) {
      unavailableQuotaResponses--;
      return reply.status(503).send({});
    }
    if (request.url === '/v1/shared/reviews' && rejectReview) {
      rejectReview = false;
      return reply.status(403).send({
        code: 'FORBIDDEN',
        message: 'review authority changed',
        correlationId: 'review-rejected',
      });
    }
  });
  app.addHook('preHandler', async (request, reply) => {
    const body = request.body;
    if (
      request.url === '/v1/shared/pool-publication' &&
      unavailableConfirmation &&
      body &&
      typeof body === 'object' &&
      'action' in body &&
      body.action === 'confirm'
    ) {
      unavailableConfirmation = false;
      return reply.status(503).send({
        code: 'EXTERNAL_UNAVAILABLE',
        message: 'confirmation unavailable',
        correlationId: 'confirmation-unavailable',
      });
    }
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url === '/v1/shared/reviews' && reply.statusCode === 200 && lostReviewResponses) {
      lostReviewResponses--;
      void reply.status(503);
      return '{}';
    }
    return payload;
  });
  registerPoolJoinRoutes(
    app,
    new PoolInvitesService({
      coordinatorUrl: h.baseUrl,
      binaryBaseUrl: origin,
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
  const runners: SharedRunner[] = [];
  async function runner(
    user: 'alice' | 'bob',
    driver: ProviderDriver,
    extra: Partial<TurnkeyRunnerOptions> = {},
    roles = [
      planning ? 'planner' : user === 'alice' ? 'worker' : 'reviewer',
    ] as RunnerConfiguration['profiles'][number]['role'][],
    settings: {
      maxSlots?: number;
      capabilities?: string[];
      acceptedDesignReceiptId?: string;
      hostId?: string;
    } = {},
  ) {
    const alice = user === 'alice';
    const postboxHome = extra.postboxHome ?? join(h.root, user);
    const credentialFile = join(h.root, `${user}-token`);
    await writeFile(credentialFile, alice ? tokens.contributor : tokens.other, { mode: 0o600 });
    const workspaces = (alice ? ['workspace-a', 'workspace-control'] : ['workspace-b'])
      .slice(0, settings.maxSlots)
      .map((id, index) => ({
        id,
        repositoryId: '20',
        isolation: 'isolated' as const,
        root: join(postboxHome, 'worktrees', 'owner', 'repo', `slot-${index + 1}`),
      }));
    const config: RunnerConfiguration = {
      coordinatorUrl,
      credentialFile,
      scopeId: 'scope',
      hostId: settings.hostId ?? user,
      agentId: `turnkey-${user}`,
      capabilities: settings.capabilities ?? ['typescript'],
      maxConcurrent: workspaces.length,
      workspaces,
      artifactOrigins: [origin],
      ...(settings.acceptedDesignReceiptId === undefined
        ? {}
        : { acceptedDesignReceiptId: settings.acceptedDesignReceiptId }),
      profiles: roles.map((role) => ({
        role,
        provider: driver.id,
        transport: 'cli',
        executable: process.execPath,
        args: [],
        allowedEnvKeys: [],
      })),
    };
    const value = new SharedRunner(config, {
      now: () => h.clock.now().getTime(),
      turnkey: {
        postboxHome,
        repoScope: 'owner/repo',
        remoteUrl,
        baseBranch: 'main',
        driver,
        publishArtifacts,
        ...extra,
      },
    });
    runners.push(value);
    return value;
  }
  const close = async () => {
    await Promise.all(runners.map((runner) => runner.stop()));
    await app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await h.close();
  };
  return {
    h,
    artifacts,
    origin,
    coordinatorUrl,
    poolClaim(invitation: Parameters<typeof h.claimInput>[1], requestId: string) {
      return app.inject({
        method: 'POST',
        url: '/v1/shared/claims',
        headers: { authorization: `Bearer ${tokens.other}` },
        payload: h.claimInput('b', invitation, requestId),
      });
    },
    repository,
    remoteUrl,
    runner,
    close,
    failNextQuotaResponses(count: number) {
      unavailableQuotaResponses = count;
    },
    rejectNextReview() {
      rejectReview = true;
    },
    loseReviewResponses(count: number) {
      lostReviewResponses = count;
    },
    failNextConfirmation() {
      unavailableConfirmation = true;
    },
  };
}

it.each(['pass', 'fail'] as const)(
  'owns the commit and gates publication on isolated checks: %s',
  async (status) => {
    const f = await fixture();
    try {
      const prepare = vi.fn(async () => {});
      const verify = vi.fn(async (slot: { path: string }, sha: string) => {
        expect(await git(slot.path, 'rev-parse', 'HEAD')).toBe(sha);
        expect(await git(slot.path, 'status', '--porcelain')).toBe('');
        expect(await git(slot.path, 'show', 'HEAD:tracked.txt')).toBe('new content');
        expect(await git(slot.path, 'show', 'HEAD:new.txt')).toBe('added');
        if (status === 'fail') throw new Error('test failed: Bearer should-not-leak');
      });
      const worker = await f.runner(
        'alice',
        fakeDriver('codex', async ({ cwd, prompt }) => {
          expect(prepare).toHaveBeenCalledOnce();
          expect(prompt).toContain('Do not stage, commit, or push');
          await writeFile(join(cwd, 'tracked.txt'), 'new content\n');
          await writeFile(join(cwd, 'new.txt'), 'added\n');
          return {
            kind: 'completed',
            sessionId: null,
            outcome: { outcome: 'completed', delivery: 'runner' },
          };
        }),
        { workerChecks: { prepare, verify } },
      );
      await worker.step();
      await worker.settle();
      expect(verify, JSON.stringify(worker.events)).toHaveBeenCalledOnce();
      const record = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes.at(-1)!;
      expect(record.outcome).toBe(status === 'pass' ? 'completed' : 'failed');
      if (status === 'pass') {
        expect(record.checks).toMatchObject([{ name: 'test', status: 'pass' }]);
        expect(record.sourceDigest).toBeTruthy();
        const reviewer = await f.runner(
          'bob',
          fakeDriver('codex', async ({ cwd, prompt }) => {
            expect(prepare).toHaveBeenCalledTimes(2);
            expect(verify).toHaveBeenCalledTimes(2);
            expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(verify.mock.calls[0]![1]);
            expect(prompt).toContain('Independent runner verification passed');
            return {
              kind: 'completed',
              sessionId: null,
              outcome: { decision: 'SHIP', feedback: 'Reviewed the independently tested tree.' },
            };
          }),
          { workerChecks: { prepare, verify } },
        );
        await reviewer.step();
        await reviewer.settle();
        expect(verify, JSON.stringify(reviewer.events)).toHaveBeenCalledTimes(2);
        expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('ready');
      } else {
        expect(record.note).toContain('verification');
        expect(JSON.stringify(record)).not.toContain('should-not-leak');
        expect(record.sourceDigest).toBeUndefined();
      }
    } finally {
      await f.close();
    }
  },
  30_000,
);

it('corrects empty runner delivery once without publishing or claiming a new attempt', async () => {
  const f = await fixture();
  try {
    const driver = vi.fn<ProviderDriver['executeTurn']>(async () => ({
      kind: 'completed',
      sessionId: null,
      outcome: {
        outcome: 'completed',
        delivery: 'runner',
        checks: [{ name: 'test', status: 'pass' }],
      },
    }));
    const alice = await f.runner('alice', fakeDriver('codex', driver));
    for (let i = 0; i < 3; i++) {
      await alice.step();
      await alice.settle();
    }
    expect(driver).toHaveBeenCalledTimes(2);
    expect(driver.mock.calls[1]![0].prompt).toContain('NO_COMMITS_PRODUCED');
    expect(f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes).toMatchObject([
      { attempt: 0, outcome: 'failed', note: 'worker produced no edits' },
    ]);
  } finally {
    await f.close();
  }
});

it('keeps actionable worker failure categories without publishing provider text', async () => {
  const f = await fixture();
  try {
    const worker = await f.runner(
      'alice',
      fakeDriver('codex', async () => ({
        kind: 'completed',
        sessionId: null,
        outcome: {
          outcome: 'failed',
          note: 'index.lock permission denied; missing plugin dependencies; Bearer private-token',
        },
      })),
    );
    await worker.step();
    await worker.settle();
    const record = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes.at(-1)!;
    expect(record.note).toContain('Git index');
    expect(record.note).toContain('dependencies');
    expect(record.note).not.toContain('private-token');
    const board = f.h.services.missionControl.getBoard(tenant, f.h.runId, new Set(['scope']));
    expect(board.tasks.find((t) => t.taskId === f.h.ids.a)?.failureReason).toBe(record.note);
  } finally {
    await f.close();
  }
});

it('rescues a killed runner’s one-slot checkout before claiming work in another run', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const slot = join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1');
  const replacementTurn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
    expect(cwd).toBe(slot);
    expect(await git(cwd, 'status', '--porcelain')).toBe('');
    expect(await readFile(join(cwd, 'tracked.txt'), 'utf8')).toBe('original\n');
    await expect(readFile(join(cwd, 'orphan.txt'))).rejects.toHaveProperty('code', 'ENOENT');
    await writeFile(join(cwd, 'next.txt'), 'unrelated work\n');
    await git(cwd, 'add', 'next.txt');
    await git(cwd, 'commit', '-m', 'Finish unrelated work');
    return {
      kind: 'completed',
      sessionId: null,
      outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
    };
  });
  const replacement = await f.runner(
    'alice',
    fakeDriver('claude-code', replacementTurn),
    {},
    ['worker'],
    {
      maxSlots: 1,
      capabilities: ['independent'],
    },
  );
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { SharedRunner } from ${JSON.stringify(new URL('../src/adapters/shared-runner.ts', import.meta.url).href)};
     import { writeFile } from 'node:fs/promises';
     import { join } from 'node:path';
     const runner = new SharedRunner(${JSON.stringify({ ...replacement.config, capabilities: ['typescript'] })}, {
       now: () => ${f.h.clock.now().getTime()},
       turnkey: { postboxHome: ${JSON.stringify(postboxHome)}, repoScope: 'owner/repo',
         remoteUrl: ${JSON.stringify(f.remoteUrl)}, baseBranch: 'main',
         publishArtifacts: async () => { throw new Error('interrupted work must not publish'); },
         driver: { id: 'claude-code', detect: async () => process.execPath, classifyQuotaError: () => null,
           async executeTurn({ cwd }) {
             await writeFile(join(cwd, 'tracked.txt'), 'orphan tracked edit\\n');
             await writeFile(join(cwd, 'orphan.txt'), 'orphan untracked edit\\n');
             process.stdout.write('dirty slot ready\\n');
             process.stdin.resume();
             return new Promise(() => {});
           },
         },
       },
     });
     await runner.step();
     await runner.settle();`,
    ],
    { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'inherit'], shell: false },
  );
  const ended = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  try {
    expect(
      await Promise.race([
        once(lines, 'line').then(([line]) => line),
        ended.then(() => {
          throw new Error('Runner exited before writing dirty work');
        }),
      ]),
    ).toBe('dirty slot ready');
    const leasePath = join(slot, '..', '.slot-1.lease');
    expect(JSON.parse(await readFile(leasePath, 'utf8'))).toMatchObject({
      ownerPid: child.pid,
      taskId: f.h.ids.a,
    });
    child.kill('SIGKILL');
    expect(await ended).toEqual([null, 'SIGKILL']);
    expect(await readFile(join(slot, 'orphan.txt'), 'utf8')).toBe('orphan untracked edit\n');

    const unrelated = f.h.publishFixtureWork('other', ['independent'], 'unrelated-run');
    const grant = f.h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    f.h.store.putSharedGrant({ ...grant, capabilities: [...grant.capabilities, 'independent'] });
    f.h.shared.credentials.find(({ id }) => id === 'contributor')!.capabilities.push('independent');
    const [oldAssignment] = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.assignments;
    const recovery = await f.h.request('recover', {
      ...envelope('verified-hard-exit'),
      runId: f.h.runId,
      assignmentId: oldAssignment!.assignmentId,
      expectedLeaseRevision: oldAssignment!.leaseRevision,
      expectedRevision: f.h.store.getCrewRevision(tenant, f.h.runId),
      proofKind: 'verified_stop',
      proofEvidenceDigest: hash('The runner and its in-process provider exited on SIGKILL'),
      note: 'Verified stop of the interrupted process',
    });
    expect(recovery.status, JSON.stringify(recovery.body)).toBe(200);

    await replacement.step();
    await replacement.settle();
    expect(replacementTurn.mock.calls, JSON.stringify(replacement.events)).toHaveLength(1);
    expect(f.h.store.getTask(tenant, unrelated)).toMatchObject({ attempt: 0, state: 'completed' });

    const repo = join(postboxHome, 'repos', 'owner', 'repo');
    const rescue = `refs/postbox/rescue/${f.h.runId}/%${Buffer.from(f.h.ids.a).toString('base64url')}/0`;
    expect(await git(repo, 'show', `${rescue}:tracked.txt`)).toBe('orphan tracked edit');
    expect(await git(repo, 'show', `${rescue}:orphan.txt`)).toBe('orphan untracked edit');
    await expect(readFile(leasePath)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
    await f.close();
  }
}, 30_000);

function fakeDriver(
  id: ProviderDriver['id'],
  executeTurn: ProviderDriver['executeTurn'],
): ProviderDriver {
  return { id, detect: async () => process.execPath, executeTurn, classifyQuotaError: () => null };
}

it.skipIf(process.platform === 'win32')(
  'quarantines a dead runner’s slot until its detached provider exits, then rescues its final edits',
  async () => {
    const f = await fixture();
    const postboxHome = join(f.h.root, 'alice');
    const repo = join(postboxHome, 'repos', 'owner', 'repo');
    const slot = join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1');
    const leasePath = join(slot, '..', '.slot-1.lease');
    const rescue = `refs/postbox/rescue/${f.h.runId}/%${Buffer.from(f.h.ids.a).toString('base64url')}/0`;
    const executable = join(f.h.root, 'claude');
    const started = join(f.h.root, 'provider-started');
    const finish = join(f.h.root, 'provider-finish');
    let providerExited!: () => void;
    let releaseOriginal!: () => void;
    const exited = new Promise<void>((resolve) => {
      providerExited = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      releaseOriginal = resolve;
    });
    try {
      await writeFile(
        executable,
        `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync('tracked.txt', 'orphan tracked edit\\n');
fs.writeFileSync('orphan.txt', 'initial orphan edit\\n');
fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(finish)})) return;
  fs.writeFileSync('orphan.txt', 'final orphan edit\\n');
  clearInterval(timer);
}, 10);
`,
        { mode: 0o700 },
      );
      const claude = new ClaudeCodeDriver({ executable });
      const original = await f.runner(
        'alice',
        fakeDriver('claude-code', async (turn) => {
          try {
            return await claude.executeTurn(turn);
          } finally {
            providerExited();
            await cleanup;
          }
        }),
        {},
        ['worker'],
        { maxSlots: 1 },
      );
      await original.step();
      const providerPid = await vi.waitFor(
        async () => {
          const pid = Number(await readFile(started, 'utf8'));
          expect(pid).toBeGreaterThan(0);
          return pid;
        },
        { timeout: 5000 },
      );
      expect(process.kill(-providerPid, 0)).toBe(true);

      // Use a reaped PID for the lease owner while keeping the real provider
      // as our child, so this also runs in containers without an init reaper.
      const deadOwner = spawn(process.execPath, ['-e', ''], { shell: false });
      expect(await once(deadOwner, 'close')).toEqual([0, null]);
      const lease = JSON.parse(await readFile(leasePath, 'utf8'));
      expect(lease.ownerPid).toBe(process.pid);
      await writeFile(leasePath, JSON.stringify({ ...lease, ownerPid: deadOwner.pid }));

      const unrelated = f.h.publishFixtureWork('other', ['independent'], 'unrelated-run');
      const grant = f.h.store.getSharedGrant(tenant, 'scope', 'pool-b')!;
      f.h.store.putSharedGrant({ ...grant, capabilities: [...grant.capabilities, 'independent'] });
      f.h.shared.credentials.find(({ id }) => id === 'other')!.capabilities.push('independent');
      const replacementTurn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
        expect(cwd).toBe(slot);
        expect(await git(cwd, 'status', '--porcelain')).toBe('');
        expect(await readFile(join(cwd, 'tracked.txt'), 'utf8')).toBe('original\n');
        await expect(readFile(join(cwd, 'orphan.txt'))).rejects.toHaveProperty('code', 'ENOENT');
        await writeFile(join(cwd, 'next.txt'), 'unrelated work\n');
        await git(cwd, 'add', 'next.txt');
        await git(cwd, 'commit', '-m', 'Finish unrelated work');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
        };
      });
      const replacement = await f.runner(
        'bob',
        fakeDriver('codex', replacementTurn),
        { postboxHome },
        ['worker'],
        { maxSlots: 1, capabilities: ['independent'] },
      );
      await replacement.step();
      await replacement.settle();
      expect(replacement.events).toContainEqual(
        expect.objectContaining({ event: 'slot_waiting', code: 'NO_FREE_WORKTREE_SLOT' }),
      );
      expect(replacementTurn).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(leasePath, 'utf8'))).toMatchObject({
        leaseId: lease.leaseId,
        ownerPid: deadOwner.pid,
        providerPid,
      });
      expect(await readFile(join(slot, 'orphan.txt'), 'utf8')).toBe('initial orphan edit\n');
      await expect(git(repo, 'rev-parse', '--verify', rescue)).rejects.toThrow();

      await writeFile(finish, '');
      await exited;
      expect(() => process.kill(-providerPid, 0)).toThrow(/ESRCH/);
      expect(await readFile(join(slot, 'orphan.txt'), 'utf8')).toBe('final orphan edit\n');
      await replacement.step();
      await replacement.settle();
      expect(replacementTurn.mock.calls, JSON.stringify(replacement.events)).toHaveLength(1);
      expect(f.h.store.getTask(tenant, unrelated)).toMatchObject({
        attempt: 0,
        state: 'completed',
      });
      expect(await git(repo, 'show', `${rescue}:tracked.txt`)).toBe('orphan tracked edit');
      expect(await git(repo, 'show', `${rescue}:orphan.txt`)).toBe('final orphan edit');
    } finally {
      releaseOriginal();
      await f.close();
    }
  },
  30_000,
);

it.skipIf(process.platform === 'win32').each(['identified thread', 'pending dispatch'])(
  'quarantines a killed BB runner’s one-slot checkout (%s)',
  async (scenario) => {
    const f = await fixture();
    const postboxHome = join(f.h.root, 'alice');
    const slot = join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1');
    const leasePath = join(slot, '..', '.slot-1.lease');
    const repo = join(postboxHome, 'repos', 'owner', 'repo');
    const rescue = `refs/postbox/rescue/${f.h.runId}/%${Buffer.from(f.h.ids.a).toString('base64url')}/0`;
    const executable = join(f.h.root, 'bb');
    const state = join(f.h.root, 'bb-thread.json');
    const reply = join(f.h.root, 'bb-reply');
    const responseSent = join(f.h.root, 'bb-response-sent');
    const pending = scenario === 'pending dispatch';
    const threadId = 'thr_checkout_owner';
    const thread = {
      id: threadId,
      environmentId: 'env_slot',
      status: 'active',
      queuedMessageCount: 0,
      activeBackgroundAgentCount: 0,
    };
    const activity = {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    };
    const writeState = (status: string, queuedMessageCount = 0, activeBackgroundCommandCount = 0) =>
      writeFile(
        state,
        JSON.stringify({
          thread: { ...thread, status, queuedMessageCount },
          activity: { ...activity, activeBackgroundCommandCount },
        }),
      );
    let original: ReturnType<typeof spawn> | undefined;
    let ended: Promise<unknown[]> | undefined;
    try {
      await writeFile(
        executable,
        `#!${process.execPath}
const fs = require('node:fs');
const [command, id] = process.argv.slice(3);
const state = ${JSON.stringify(state)};
const reply = ${JSON.stringify(reply)};
const thread = ${JSON.stringify(thread)};
const activity = ${JSON.stringify(activity)};
const emit = (value) => process.stdout.write(JSON.stringify(value));
if (command === 'spawn') {
  fs.writeFileSync('tracked.txt', 'initial BB edit\\n');
  fs.writeFileSync('orphan.txt', 'initial BB file\\n');
  fs.writeFileSync(state, JSON.stringify({ thread, activity }));
  if (${pending}) {
    process.stdout.on('error', () => process.exit(0));
    setTimeout(() => process.exit(2), 8000).unref();
    const timer = setInterval(() => {
      if (!fs.existsSync(reply)) return;
      clearInterval(timer);
      fs.writeFileSync(${JSON.stringify(responseSent)}, 'finished');
      emit({ id: thread.id });
    }, 10);
  } else emit({ id: thread.id });
} else if (command === 'show' && id === thread.id) {
  const current = JSON.parse(fs.readFileSync(state, 'utf8'));
  if (!current) process.exit(2);
  emit({ thread: current.thread, environment: { path: ${JSON.stringify(slot)} } });
} else if (command === 'list' && id === '--thread' && process.argv[5] === thread.id) {
  const current = JSON.parse(fs.readFileSync(state, 'utf8'));
  emit([{
    id: current.thread.id, environmentId: current.thread.environmentId, status: current.thread.status,
    queuedWork: 'none', hasPendingInteraction: false, activity: current.activity,
  }]);
} else if (command === 'log') emit([]);
else process.exit(2);
`,
        { mode: 0o700 },
      );
      const replacementTurn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
        expect(cwd).toBe(slot);
        expect(await git(cwd, 'status', '--porcelain')).toBe('');
        expect(await readFile(join(cwd, 'tracked.txt'), 'utf8')).toBe('original\n');
        await expect(readFile(join(cwd, 'orphan.txt'))).rejects.toHaveProperty('code', 'ENOENT');
        await writeFile(join(cwd, 'next.txt'), 'unrelated work\n');
        await git(cwd, 'add', 'next.txt');
        await git(cwd, 'commit', '-m', 'Finish unrelated work');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
        };
      });
      const replacement = await f.runner(
        'bob',
        fakeDriver('codex', replacementTurn),
        { postboxHome },
        ['worker'],
        { maxSlots: 1, capabilities: ['independent'] },
      );
      const setup = await f.runner('alice', fakeDriver('bb', vi.fn()), {}, ['worker'], {
        maxSlots: 1,
      });
      original = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import { SharedRunner } from ${JSON.stringify(new URL('../src/adapters/shared-runner.ts', import.meta.url).href)};
           import { BbDriver } from ${JSON.stringify(new URL('../src/adapters/providers/bb.ts', import.meta.url).href)};
           const runner = new SharedRunner(${JSON.stringify(setup.config)}, {
             now: () => ${f.h.clock.now().getTime()},
             turnkey: { postboxHome: ${JSON.stringify(postboxHome)}, repoScope: 'owner/repo',
               remoteUrl: ${JSON.stringify(f.remoteUrl)}, baseBranch: 'main',
               publishArtifacts: async () => { throw new Error('interrupted work must not publish'); },
               driver: new BbDriver({ executable: ${JSON.stringify(executable)}, projectId: 'prj_pool' }),
             },
           });
           await runner.step();
           await runner.settle();`,
        ],
        { cwd: process.cwd(), stdio: 'inherit', shell: false },
      );
      ended = once(original, 'close');
      const lease = await vi.waitFor(
        async () => {
          expect(JSON.parse(await readFile(state, 'utf8'))).toEqual({ thread, activity });
          const lease = JSON.parse(await readFile(leasePath, 'utf8'));
          expect(lease).toMatchObject({
            ownerPid: original?.pid,
            bbDispatch: {
              executable,
              state: pending ? 'dispatching' : 'spawned',
              ...(pending ? {} : { threadId }),
            },
          });
          if (pending) expect(lease.bbDispatch).not.toHaveProperty('threadId');
          return lease;
        },
        { timeout: 5000 },
      );
      original.kill('SIGKILL');
      expect(await ended).toEqual([null, 'SIGKILL']);

      const unrelated = f.h.publishFixtureWork('other', ['independent'], 'bb-unrelated-run');
      const grant = f.h.store.getSharedGrant(tenant, 'scope', 'pool-b')!;
      f.h.store.putSharedGrant({ ...grant, capabilities: [...grant.capabilities, 'independent'] });
      f.h.shared.credentials.find(({ id }) => id === 'other')!.capabilities.push('independent');
      vi.stubEnv('PATH', `${f.h.root}${delimiter}${process.env.PATH ?? ''}`);

      const expectQuarantine = async () => {
        await replacement.step();
        await replacement.settle();
        expect(replacement.events).toContainEqual(
          expect.objectContaining({ event: 'slot_waiting', code: 'NO_FREE_WORKTREE_SLOT' }),
        );
        expect(replacementTurn).not.toHaveBeenCalled();
        expect(JSON.parse(await readFile(leasePath, 'utf8'))).toEqual(lease);
        await expect(git(repo, 'rev-parse', '--verify', rescue)).rejects.toThrow();
      };
      await expectQuarantine();
      expect(await readFile(join(slot, 'orphan.txt'), 'utf8')).toBe('initial BB file\n');
      if (pending) {
        await writeFile(reply, 'allow response after runner death');
        await vi.waitFor(() => readFile(responseSent), { timeout: 3000 });
        await writeState('idle');
        await expectQuarantine();
        return;
      }

      await writeFile(state, 'null');
      await expectQuarantine();
      await writeState('idle', 1);
      await expectQuarantine();
      await writeState('idle', 0, 1);
      await expectQuarantine();
      await writeFile(join(slot, 'tracked.txt'), 'final BB edit\n');
      await writeFile(join(slot, 'orphan.txt'), 'final BB file\n');
      await writeState('idle');
      await replacement.step();
      await replacement.settle();
      expect(replacementTurn.mock.calls, JSON.stringify(replacement.events)).toHaveLength(1);
      expect(f.h.store.getTask(tenant, unrelated)).toMatchObject({
        attempt: 0,
        state: 'completed',
      });
      expect(await git(repo, 'show', `${rescue}:tracked.txt`)).toBe('final BB edit');
      expect(await git(repo, 'show', `${rescue}:orphan.txt`)).toBe('final BB file');
    } finally {
      if (original?.exitCode === null && original.signalCode === null) original.kill('SIGKILL');
      await ended;
      if (pending) await writeFile(reply, 'cleanup');
      vi.unstubAllEnvs();
      await f.close();
    }
  },
  30_000,
);

it('uses real repository deltas under FleetOS paths', async () => {
  const f = await fixture();
  try {
    const base = await git(f.repository, 'rev-parse', 'HEAD');
    await writeFile(join(f.repository, 'tracked.txt'), 'edited\n');
    const manifest = await collectSourceManifest(f.repository, '20', base, ['tracked.txt']);
    expect(manifest.files).toEqual([
      { path: 'tracked.txt', mode: 'file', digest: hash('edited\n') },
    ]);
  } finally {
    await f.close();
  }
});

it('reconciles a non-conflicting sibling that ships from another host during publication', async () => {
  const f = await fixture();
  try {
    const run = {
      tenantId: 'team',
      runId: 'sibling-run',
      repoScope: 'owner/repo',
      remoteUrl: f.remoteUrl,
      baseBranch: 'main',
    };
    const left = new WorktreeSlotPool({ postboxHome: join(f.h.root, 'left') });
    const right = new WorktreeSlotPool({ postboxHome: join(f.h.root, 'right') });
    await left.prepareRun(run);
    await right.prepareRun(run);
    const records = await Promise.all(
      [left, right].map(async (pool, index) => {
        const target = { ...run, taskId: `sibling-${index}`, attempt: 0 };
        const worker = await pool.claimWork(target);
        await writeFile(join(worker.path, `sibling-${index}.txt`), 'sibling\n');
        await git(worker.path, 'add', '.');
        await git(worker.path, 'commit', '-m', 'Implement sibling');
        const record = await pool.completeWork(worker);
        return { pool, review: await pool.claimReview(target), head: record.reviewedSha! };
      }),
    );
    const [first, second] = records;
    let raced = false;
    await first!.pool.completeReview(first!.review, 'SHIP', async () => {
      if (!raced) {
        raced = true;
        await second!.pool.completeReview(second!.review, 'SHIP', async () => {});
      }
    });
    const branch = 'refs/heads/postbox/run-sibling-run';
    for (const { head } of records)
      await expect(git(f.remoteUrl, 'merge-base', '--is-ancestor', head, branch)).resolves.toBe('');
  } finally {
    await f.close();
  }
}, 30_000);

function seedPlanningProjection(f: Awaited<ReturnType<typeof fixture>>) {
  const metadata = f.h.store.getSharedRun(tenant, f.h.runId)!;
  metadata.taskLabels = {};
  metadata.projection = {
    parentIssueNumber: 97,
    tasks: {},
    intents: [
      {
        key: 'dashboard',
        kind: 'dashboard',
        marker: '<!-- fixture-dashboard -->',
        state: 'pending',
        generation: 0,
        retries: 0,
        desiredRevision: 0,
        payloadHash: hash(''),
      },
    ],
  };
  f.h.store.putSharedRun(metadata);
}

it.each([true, false])(
  'resolves a planning receipt from the coordinator (enabled: %s)',
  async (enabled) => {
    const f = await fixture(true);
    const bridge = createPoolBridge(new URL(f.coordinatorUrl), join(f.h.root, 'alice-token'));
    const client = new Client({ name: 'planning-authority-test', version: '1.0' });
    try {
      f.h.acceptedDesigns[0]!.enabled = enabled;
      seedPlanningProjection(f);
      const driver = vi.fn<ProviderDriver['executeTurn']>(async () => ({
        kind: 'completed',
        sessionId: null,
        outcome: {
          tasks: [
            {
              key: 'integration',
              title: 'Integration',
              description: 'Integrate the scoped change',
              dependsOn: [],
              role: 'worker',
              capabilities: ['typescript'],
              reviewCapabilities: ['typescript'],
              substantial: true,
              integration: true,
            },
          ],
        },
      }));
      const alice = await f.runner('alice', fakeDriver('claude-code', driver));
      await alice.step();
      await alice.settle();
      const run = f.h.store.getSharedRun(tenant, f.h.runId)!;
      if (enabled) {
        expect(driver.mock.calls, JSON.stringify(alice.events)).toHaveLength(1);
        expect(run.planningState).toBe('planned');
        expect(run.coordination!.assignments).toMatchObject([
          { kind: 'planning', designAuthorization: { receiptId: 'design' } },
        ]);
        expect(f.h.store.listTasks(f.h.runId)).toMatchObject([
          { description: 'Integrate the scoped change' },
        ]);
      } else {
        expect(driver).not.toHaveBeenCalled();
        expect(run.planningState).toBe('queued');
        expect(run.coordination!.assignments).toEqual([]);
        expect(alice.events).toContainEqual(
          expect.objectContaining({
            event: 'planning_authority_unavailable',
            runId: f.h.runId,
          }),
        );
      }

      const registered = alice.events.find(({ event }) => event === 'registered')!;
      const args = {
        scopeId: 'scope',
        runId: f.h.runId,
        sessionId: registered.sessionId,
        generation: registered.generation,
      };
      const authority = poolInviteContract.planningAuthority;
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await bridge.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools).toContainEqual(
        expect.objectContaining({ name: authority.tool }),
      );
      const response = await client.callTool({ name: authority.tool, arguments: args });
      expect(response).toMatchObject({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              scopeId: 'scope',
              runId: f.h.runId,
              acceptedDesignReceiptId: enabled ? 'design' : null,
            }),
          },
        ],
      });
      const denied = await fetch(new URL(authority.path, f.coordinatorUrl), {
        method: authority.method,
        headers: { authorization: `Bearer ${tokens.other}`, 'content-type': 'application/json' },
        body: JSON.stringify(args),
      });
      expect(denied.status).toBe(403);
    } finally {
      await client.close();
      await bridge.close();
      await f.close();
    }
  },
  30_000,
);

it.each(['graph', 'format', 'both'])(
  'bounds planner corrections before submission: %s',
  async (failure) => {
    const f = await fixture(true);
    try {
      seedPlanningProjection(f);
      let turns = 0;
      const driver = fakeDriver('codex', async ({ prompt }) => {
        turns++;
        expect(prompt).toContain('exactly one integration');
        if (turns === 2) expect(prompt).toContain('INVALID_INITIAL_PLAN');
        if (turns === 1 && failure !== 'graph')
          validatedOutcome('codex', 'planner', 'no tasks here');
        const task = {
          key: 'work',
          title: 'Work',
          description: 'Implement',
          dependsOn: [],
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
          substantial: false,
          integration: false,
        };
        return {
          kind: 'completed',
          sessionId: null,
          outcome: {
            tasks: [
              task,
              {
                ...task,
                key: 'verify',
                title: 'Verify',
                dependsOn: ['work'],
                integration: turns === 2 && failure !== 'both',
              },
            ],
          },
        };
      });
      const alice = await f.runner('alice', driver);
      await alice.step();
      await alice.settle();
      expect(f.h.store.listTasks(f.h.runId)).toHaveLength(0);
      await alice.step();
      await alice.settle();
      if (failure === 'both') {
        await alice.step();
        await alice.settle();
        expect(turns).toBe(2);
        expect(f.h.store.listTasks(f.h.runId)).toHaveLength(0);
        expect(JSON.stringify(alice.events)).not.toContain('no tasks here');
        return;
      }
      expect(turns, JSON.stringify(alice.events)).toBe(2);
      expect(f.h.store.getSharedRun(tenant, f.h.runId)).toMatchObject({
        planningState: 'planned',
        planningAttempt: 0,
      });
      expect(f.h.store.listTasks(f.h.runId)).toHaveLength(2);
    } finally {
      await f.close();
    }
  },
);

it('fences a quota-limited planner and reissues the same planning attempt after its reset', async () => {
  const f = await fixture(true);
  try {
    const now = f.h.clock.now().getTime();
    const driver = vi.fn<ProviderDriver['executeTurn']>(async () => ({
      kind: 'quota',
      sessionId: null,
      quota: {
        provider: 'claude-code',
        state: 'paused_limit',
        utilizationPct: 100,
        reason: 'usage limit',
        updatedAt: new Date(now).toISOString(),
        resetsAt: new Date(now + 60_000).toISOString(),
      },
    }));
    const alice = await f.runner('alice', fakeDriver('claude-code', driver), {}, ['planner'], {
      acceptedDesignReceiptId: 'design',
    });
    await alice.step();
    await alice.settle();
    const run = () => f.h.store.getSharedRun(tenant, f.h.runId)!;
    expect(driver).toHaveBeenCalledTimes(1);
    expect(run()).toMatchObject({ planningAttempt: 0, planningState: 'queued' });
    expect(run().coordination!.assignments).toMatchObject([
      { kind: 'planning', planningAttempt: 0, state: 'fenced' },
    ]);
    expect(run().coordination!.invitations).toMatchObject([
      { kind: 'planning', planningAttempt: 0, state: 'retired' },
      { kind: 'planning', planningAttempt: 0, state: 'active' },
    ]);
    expect(alice.events).toContainEqual(
      expect.objectContaining({ event: 'quota_released', attempt: 0, retryCost: 0 }),
    );
    await alice.step();
    expect(driver).toHaveBeenCalledTimes(1);
    driver.mockImplementationOnce(async () => ({
      kind: 'completed',
      outcome: { tasks: [] },
      sessionId: null,
    }));
    f.h.clock.advanceMs(30_000);
    await alice.step();
    expect(driver).toHaveBeenCalledTimes(1);
    f.h.clock.advanceMs(30_001);
    await alice.step();
    await alice.settle();
    expect(driver.mock.calls, JSON.stringify(alice.events)).toHaveLength(2);
    expect(run().coordination!.assignments).toMatchObject([
      { kind: 'planning', planningAttempt: 0, state: 'fenced' },
      { kind: 'planning', planningAttempt: 0, state: 'active' },
    ]);
  } finally {
    await f.close();
  }
}, 30_000);

it.each([
  'ship',
  'modified tree',
  'dirty worker',
  'rework',
  'rejected review',
  'lost response',
  'lost response across restart',
  'confirmation unavailable across restart',
] as const)(
  'runs Claude work and pinned independent Codex review (%s)',
  async (scenario) => {
    const f = await fixture();
    try {
      const loseReview =
        scenario === 'lost response' || scenario === 'lost response across restart';
      const loseConfirmation = scenario === 'confirmation unavailable across restart';
      let reviewedSha: string | undefined;
      let workTurns = 0;
      let reviewTurns = 0;
      const charter = 'Run the configured tests.\n';
      const alice = await f.runner(
        'alice',
        fakeDriver('claude-code', async (turn) => {
          expect(turn.resumeSessionId).toBe(
            scenario === 'rework' && workTurns > 0 ? 'worker-context' : undefined,
          );
          expect(turn.prompt).toContain(charter.trim());
          if (scenario === 'rework' && workTurns > 0) {
            expect(turn.prompt).toContain('Reviewed exact commit.');
            expect(turn.prompt).toContain('Cover the interrupted case');
            expect(turn.prompt).not.toContain('secret-canary-value');
          }
          expect(turn.cwd).toContain('/worktrees/owner/repo/slot-');
          if (scenario === 'dirty worker' && workTurns > 0) {
            expect(turn.prompt).toContain('DIRTY_WORKTREE');
            expect(await readFile(join(turn.cwd, 'tracked.txt'), 'utf8')).toBe('implemented 1\n');
          }
          await writeFile(join(turn.cwd, 'tracked.txt'), `implemented ${++workTurns}\n`);
          if (scenario !== 'dirty worker' || workTurns > 1) {
            await git(turn.cwd, 'add', '.');
            await git(turn.cwd, 'commit', '-m', 'Fixes #97');
          }
          return {
            kind: 'completed',
            sessionId: 'worker-context',
            outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
          };
        }),
        { loadCharter: async () => ({ charterSha256: hash(charter), renderedMarkdown: charter }) },
      );
      const bob = await f.runner(
        'bob',
        fakeDriver('codex', async (turn) => {
          expect(turn.role).toBe('reviewer');
          expect(turn.resumeSessionId).toBeUndefined();
          reviewedSha = await git(turn.cwd, 'rev-parse', 'HEAD');
          reviewTurns++;
          expect(await readFile(join(turn.cwd, 'tracked.txt'), 'utf8')).toBe(
            `implemented ${workTurns}\n`,
          );
          expect(await git(turn.cwd, 'log', '-1', '--format=%B')).toBe('Refs #97');
          if (scenario === 'modified tree') {
            if (reviewTurns === 1)
              await writeFile(join(turn.cwd, 'rogue.txt'), 'invalid review edit');
            else
              await expect(readFile(join(turn.cwd, 'rogue.txt'))).rejects.toHaveProperty(
                'code',
                'ENOENT',
              );
          }
          return {
            kind: 'completed',
            sessionId: 'reviewer-context',
            outcome: {
              decision: scenario === 'rework' && reviewTurns === 1 ? 'NEEDS_WORK' : 'SHIP',
              feedback: 'Reviewed exact commit.',
              ...(scenario === 'rework' && reviewTurns === 1
                ? {
                    findings: [
                      {
                        id: 'R1',
                        severity: 'P2',
                        title: 'Missing regression',
                        detail: 'Cover the interrupted case. Bearer secret-canary-value',
                        filePath: 'tracked.txt',
                        line: 1,
                        inDiff: true,
                      },
                    ],
                  }
                : {}),
            },
          };
        }),
        {},
        scenario === 'rework' ? ['reviewer', 'worker'] : ['reviewer'],
      );
      await alice.step();
      await alice.settle();
      if (scenario === 'dirty worker') {
        expect(alice.events).toContainEqual(
          expect.objectContaining({ event: 'provider_result_rejected', code: 'DIRTY_WORKTREE' }),
        );
        expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({
          state: 'claimed',
          attempt: 0,
        });
        f.h.clock.advanceMs(19_000);
        await alice.step();
        await alice.settle();
        expect(workTurns).toBe(2);
      }
      expect(f.h.store.getTask(tenant, f.h.ids.a)?.state).toBe('completed');
      if (scenario === 'rejected review') f.rejectNextReview();
      if (loseReview) f.loseReviewResponses(2);
      if (loseConfirmation) f.failNextConfirmation();
      await bob.step();
      await bob.settle();
      if (scenario === 'rejected review') {
        await bob.stop();
        const replacement = await f.runner(
          'bob',
          fakeDriver('codex', async () => {
            throw new Error('replacement may not publish a rejected review');
          }),
        );
        await replacement.step();
        await replacement.settle();
        await expect(
          git(f.remoteUrl, 'rev-parse', '--verify', `refs/heads/postbox/run-${f.h.runId}`),
        ).rejects.toThrow();
        expect(f.h.store.listReviewsForTask(f.h.ids.a)).toEqual([]);
        expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('blocked');
        return;
      }
      if (loseReview || loseConfirmation) {
        expect(f.h.store.listReviewsForTask(f.h.ids.a)).toMatchObject([{ decision: 'SHIP' }]);
        const branch = git(
          f.remoteUrl,
          'rev-parse',
          '--verify',
          `refs/heads/postbox/run-${f.h.runId}`,
        );
        if (loseConfirmation) {
          await expect(branch).resolves.toBe(reviewedSha);
          expect(bob.events).toContainEqual(
            expect.objectContaining({
              event: 'publication_deferred',
              code: 'EXTERNAL_UNAVAILABLE',
            }),
          );
        } else {
          await expect(branch).rejects.toThrow();
        }
        const downstream = (await f.h.inbox('b', 'worker')).find(
          ({ taskId }) => taskId === f.h.ids.b,
        )!;
        const held = await f.poolClaim(downstream, 'dependent-before-publication');
        expect(held.statusCode, held.body).toBe(409);
        expect(held.json()).toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
        if (scenario !== 'lost response') {
          await bob.stop();
          const provider = vi.fn<ProviderDriver['executeTurn']>(async () => {
            throw new Error('accepted review must not run again');
          });
          const replacement = await f.runner('bob', fakeDriver('codex', provider), {
            postboxHome: join(f.h.root, 'replacement-host'),
          });
          await replacement.step();
          await replacement.settle();
          expect(provider).not.toHaveBeenCalled();
          expect(replacement.events).toContainEqual(
            expect.objectContaining({ event: 'publication_confirmed', taskId: f.h.ids.a }),
          );
        } else {
          await bob.step();
          await bob.settle();
        }
        expect(reviewTurns).toBe(1);
        expect(f.h.store.listReviewsForTask(f.h.ids.a)).toHaveLength(1);
        const unblocked = await f.poolClaim(downstream, 'dependent-before-publication');
        expect(unblocked.statusCode, unblocked.body).toBe(200);
      }
      if (scenario === 'modified tree') {
        expect(bob.events).toContainEqual(
          expect.objectContaining({
            event: 'provider_result_rejected',
            code: 'REVIEWER_MODIFIED_TREE',
          }),
        );
        expect(f.h.store.listReviewsForTask(f.h.ids.a)).toEqual([]);
        expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('blocked');
        f.h.clock.advanceMs(19_000);
        await bob.step();
        await bob.settle();
        expect(reviewTurns).toBe(2);
        expect(f.h.store.listReviewsForTask(f.h.ids.a)).toMatchObject([
          { decision: 'SHIP', attempt: 0 },
        ]);
      }
      if (scenario === 'rework') {
        expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'ready', attempt: 1 });
        await bob.step();
        await bob.settle();
        expect(bob.events).toContainEqual(
          expect.objectContaining({ event: 'claim_rejected', code: 'FORBIDDEN' }),
        );
        expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'ready', attempt: 1 });
        await alice.step();
        await alice.settle();
        expect(workTurns).toBe(2);
        expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({
          state: 'completed',
          attempt: 1,
        });
        await bob.step();
        await bob.settle();
        expect(reviewTurns).toBe(2);
      }
      expect(f.h.store.listReviewsForTask(f.h.ids.a)).toContainEqual(
        expect.objectContaining({ decision: 'SHIP' }),
      );
      expect(await git(f.remoteUrl, 'rev-parse', `refs/heads/postbox/run-${f.h.runId}`)).toBe(
        reviewedSha,
      );
      expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe(
        loseReview || loseConfirmation ? 'claimed' : 'ready',
      );
      expect(await git(f.repository, 'status', '--porcelain')).toBe('');
    } finally {
      await f.close();
    }
  },
  30_000,
);

it('hands off rework across three hosts and rejects the unchanged previous commit', async () => {
  const f = await fixture();
  const completed = {
    kind: 'completed',
    sessionId: null,
    outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
  } as const;
  try {
    let firstSha = '';
    const original = await f.runner(
      'alice',
      fakeDriver('claude-code', async ({ cwd }) => {
        await writeFile(join(cwd, 'tracked.txt'), 'first implementation\n');
        await git(cwd, 'add', 'tracked.txt');
        await git(cwd, 'commit', '-m', 'Implement first attempt');
        firstSha = await git(cwd, 'rev-parse', 'HEAD');
        return completed;
      }),
    );
    const reviewHeads: string[] = [];
    const reviewer = await f.runner(
      'bob',
      fakeDriver('codex', async ({ cwd }) => {
        reviewHeads.push(await git(cwd, 'rev-parse', 'HEAD'));
        return {
          kind: 'completed',
          sessionId: null,
          outcome: {
            decision: reviewHeads.length === 1 ? 'NEEDS_WORK' : 'SHIP',
            feedback: 'Reviewed the assigned commit.',
          },
        };
      }),
    );
    await original.step();
    await original.settle();
    await reviewer.step();
    await reviewer.settle();
    expect(reviewHeads).toEqual([firstSha]);
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'ready', attempt: 1 });
    await original.stop();
    f.h.clock.advanceMs(46_000);

    let correctionSha = '';
    const startingHeads: string[] = [];
    const replacement = await f.runner(
      'alice',
      fakeDriver('claude-code', async ({ cwd, prompt }) => {
        startingHeads.push(await git(cwd, 'rev-parse', 'HEAD'));
        if (startingHeads.length === 1) {
          await git(cwd, 'reset', '--hard', firstSha);
          return completed;
        }
        expect(prompt).toContain('NO_REWORK_COMMIT');
        expect(await readFile(join(cwd, 'tracked.txt'), 'utf8')).toBe('first implementation\n');
        await writeFile(join(cwd, 'tracked.txt'), 'corrected implementation\n');
        await git(cwd, 'add', 'tracked.txt');
        await git(cwd, 'commit', '-m', 'Address review feedback');
        correctionSha = await git(cwd, 'rev-parse', 'HEAD');
        return completed;
      }),
      { postboxHome: join(f.h.root, 'replacement-worker') },
      ['worker'],
      { hostId: 'replacement-worker' },
    );
    await replacement.step();
    await replacement.settle();
    expect(replacement.events).toContainEqual(
      expect.objectContaining({ event: 'provider_result_rejected', code: 'NO_REWORK_COMMIT' }),
    );
    expect(startingHeads).toEqual([firstSha]);
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'claimed', attempt: 1 });
    await replacement.step();
    await replacement.settle();
    expect(startingHeads).toEqual([firstSha, firstSha]);
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'completed', attempt: 1 });
    await reviewer.step();
    await reviewer.settle();
    expect(reviewHeads).toEqual([firstSha, correctionSha]);
    expect(await git(f.remoteUrl, 'rev-parse', `refs/heads/postbox/run-${f.h.runId}`)).toBe(
      correctionSha,
    );
  } finally {
    await f.close();
  }
}, 30_000);

it.each(['restarted', 'fresh'])(
  'starts the dependent at the shipped commit on a %s runner after main advances',
  async (host) => {
    const f = await fixture();
    const completed = {
      kind: 'completed',
      sessionId: null,
      outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
    } as const;
    try {
      let shippedSha = '';
      const original = await f.runner(
        'alice',
        fakeDriver('claude-code', async ({ cwd }) => {
          await writeFile(join(cwd, 'upstream.txt'), 'shipped work\n');
          await git(cwd, 'add', 'upstream.txt');
          await git(cwd, 'commit', '-m', 'Finish upstream work');
          shippedSha = await git(cwd, 'rev-parse', 'HEAD');
          return completed;
        }),
      );
      const reviewer = await f.runner(
        'bob',
        fakeDriver('codex', async () => ({
          kind: 'completed',
          sessionId: null,
          outcome: { decision: 'SHIP', feedback: 'Reviewed upstream work.' },
        })),
      );
      await original.step();
      await original.settle();
      await reviewer.step();
      await reviewer.settle();
      expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('ready');
      await original.stop();

      await writeFile(join(f.repository, 'unrelated.txt'), 'unrelated main update\n');
      await git(f.repository, 'add', 'unrelated.txt');
      await git(f.repository, 'commit', '-m', 'Advance main independently');
      await git(f.repository, 'push', f.remoteUrl, 'main');
      const head = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
        expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(shippedSha);
        expect(await readFile(join(cwd, 'upstream.txt'), 'utf8')).toBe('shipped work\n');
        await expect(readFile(join(cwd, 'unrelated.txt'))).rejects.toHaveProperty('code', 'ENOENT');
        await writeFile(join(cwd, 'dependent.txt'), 'dependent work\n');
        await git(cwd, 'add', 'dependent.txt');
        await git(cwd, 'commit', '-m', 'Finish dependent work');
        return completed;
      });
      const replacement = await f.runner(
        'alice',
        fakeDriver('claude-code', head),
        { postboxHome: join(f.h.root, host === 'restarted' ? 'alice' : 'fresh-worker') },
        ['worker'],
        { hostId: host === 'fresh' ? 'fresh-worker' : 'alice' },
      );
      await replacement.step();
      await replacement.settle();
      expect(head).toHaveBeenCalledOnce();
      expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('completed');
    } finally {
      await f.close();
    }
  },
  30_000,
);

it.each(['memory recovers', 'sibling finishes'])(
  'renews a RAM-gated guard retry until %s',
  async (recovery) => {
    const f = await fixture();
    let releaseSibling!: () => void;
    const siblingRunning = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    try {
      const siblingId = f.h.publishFixtureWork('guard-sibling');
      const ready = {
        kind: 'completed',
        sessionId: null,
        outcome: {
          outcome: 'completed',
          checks: [{ name: 'test', status: 'pass' }],
        },
      } as const;
      let siblingStarted = false;
      let dirtyTurns = 0;
      const driver = fakeDriver('claude-code', async ({ cwd, prompt }) => {
        if (prompt.includes('Component fixture guard-sibling')) {
          siblingStarted = true;
          await siblingRunning;
          await writeFile(join(cwd, 'sibling.txt'), 'sibling change\n');
        } else if (++dirtyTurns === 1) {
          await writeFile(join(cwd, 'dirty.txt'), 'preserved dirty edit\n');
          return ready;
        } else {
          expect(prompt).toContain('DIRTY_WORKTREE');
          expect(await readFile(join(cwd, 'dirty.txt'), 'utf8')).toBe('preserved dirty edit\n');
        }
        await git(cwd, 'add', '.');
        await git(cwd, 'commit', '-m', 'Finish task');
        return ready;
      });
      let freeMb = 3072;
      const memoryProbe = vi.fn(() => freeMb);
      const alice = await f.runner('alice', driver, {
        quota: { memoryProbe, minFreeMemoryMb: 2048 },
      });
      await alice.step();
      const assignment = f.h.store
        .getSharedRun(tenant, f.h.runId)!
        .coordination!.assignments.find((entry) => entry.taskId === f.h.ids.a)!;
      await vi.waitFor(
        () => {
          expect(siblingStarted).toBe(true);
          expect(alice.events).toContainEqual(
            expect.objectContaining({
              event: 'provider_result_rejected',
              code: 'DIRTY_WORKTREE',
              assignmentId: assignment.assignmentId,
            }),
          );
        },
        { timeout: 10_000 },
      );
      freeMb = 800;
      memoryProbe.mockClear();
      f.h.clock.advanceMs(19_000);
      await alice.step();
      expect(alice.events).toContainEqual(
        expect.objectContaining({
          event: 'slot_waiting',
          assignmentId: assignment.assignmentId,
          provider: 'claude-code',
          waitReason: 'memory_pressure',
          availableMemoryMb: 800,
          minFreeMemoryMb: 2048,
        }),
      );
      expect(alice.events).toContainEqual(
        expect.objectContaining({
          event: 'renewed',
          assignmentId: assignment.assignmentId,
          leaseRevision: 1,
        }),
      );
      expect(memoryProbe).toHaveBeenCalledTimes(1);
      expect(dirtyTurns).toBe(1);
      expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ state: 'claimed', attempt: 0 });

      if (recovery === 'memory recovers') freeMb = 2048;
      else {
        releaseSibling();
        await vi.waitFor(
          () => expect(f.h.store.getTask(tenant, siblingId)?.state).toBe('completed'),
          { timeout: 10_000 },
        );
      }
      await alice.step();
      await vi.waitFor(
        () => expect(f.h.store.getTask(tenant, f.h.ids.a)?.state).toBe('completed'),
        {
          timeout: 10_000,
        },
      );
      expect(dirtyTurns).toBe(2);
      releaseSibling();
      await alice.settle();
    } finally {
      releaseSibling();
      await f.close();
    }
  },
  30_000,
);

it('rescues a quota-limited turn and withholds additional low-RAM claims before the provider finishes', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.h.publishFixtureWork('extra');
    const driver = vi.fn<ProviderDriver['executeTurn']>(async (turn) => {
      turn.onPulse?.({
        phase: 'testing',
        summary: 'Running checks',
        lastProgressAt: f.h.clock.now().toISOString(),
        silentSeconds: 0,
        isSilent: false,
        waitReason: 'none',
      });
      await gate;
      const updatedAt = f.h.clock.now().toISOString();
      return {
        kind: 'quota',
        sessionId: null,
        quota: {
          provider: 'claude-code',
          state: 'paused_limit',
          utilizationPct: 100,
          reason: 'usage limit',
          updatedAt,
          resetsAt: new Date(f.h.clock.now().getTime() + 60_000).toISOString(),
        },
      };
    });
    const alice = await f.runner('alice', fakeDriver('claude-code', driver), {
      quota: { memoryProbe: () => 900 },
    });
    await alice.step();
    await vi.waitFor(() => expect(driver).toHaveBeenCalledTimes(1));
    expect(alice.events).toContainEqual(
      expect.objectContaining({ event: 'slot_waiting', waitReason: 'memory_pressure' }),
    );
    f.h.clock.advanceMs(19_000);
    await alice.step();
    const [assignment] = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.assignments;
    expect(assignment?.progressSequence).toBe(1);
    expect(f.h.store.getSharedSession(tenant, assignment!.sessionId)?.activity).toContain(
      'testing',
    );
    f.failNextQuotaResponses(2);
    release();
    await alice.settle();
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ attempt: 0, state: 'claimed' });
    await alice.step();
    expect(alice.events).toContainEqual(
      expect.objectContaining({ event: 'quota_released', attempt: 0, retryCost: 0 }),
    );
    await alice.step();
    expect(driver).toHaveBeenCalledTimes(1);
    const replacement = (await f.h.inbox('b', 'worker')).find((i) => i.taskId === f.h.ids.a);
    expect(replacement).toMatchObject({ attempt: 0 });
    expect((await f.h.claim('b', replacement!, 'quota-replacement')).status).toBe(200);
    f.h.clock.advanceMs(60_001);
    await alice.step();
    expect(alice.events).toContainEqual(
      expect.objectContaining({ event: 'quota_resumed', provider: 'claude-code' }),
    );
  } finally {
    release();
    await f.close();
  }
}, 30_000);

it('preserves exact committed candidate before checks so interruption leaves exact tree retrievable after slot cleanup without completing the task', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const repo = join(postboxHome, 'repos', 'owner', 'repo');
  const slotPath = join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1');
  const leasePath = join(postboxHome, 'worktrees', 'owner', 'repo', '.slot-1.lease');
  const baseSha = await git(f.remoteUrl, 'rev-parse', 'refs/heads/main');
  const publishArtifacts = vi.fn(async () => {
    throw new Error('interrupted candidate must not publish artifacts');
  });
  let worker: SharedRunner | undefined;
  let capturedSha = '';
  let capturedTree = '';
  let verifyError: unknown;
  let signalVerifyStarted!: () => void;
  const verifyStarted = new Promise<void>((resolve) => {
    signalVerifyStarted = resolve;
  });
  try {
    const verify = vi.fn(
      async (slot: { path: string }, sha: string, _ctx: string, signal: AbortSignal) => {
        try {
          capturedSha = sha;
          capturedTree = await git(slot.path, 'rev-parse', `${sha}^{tree}`);
          expect(await git(slot.path, 'status', '--porcelain')).toBe('');
          // Must already be preserved BEFORE checks complete or abort.
          const preEvent = worker!.events.find((e) => e.event === 'candidate_preserved');
          expect(preEvent).toBeDefined();
          expect(preEvent).toMatchObject({
            runId: f.h.runId,
            taskId: f.h.ids.a,
            attempt: 0,
            commitSha: sha,
            treeSha: capturedTree,
            durability: 'local_only',
          });
        } catch (error) {
          verifyError = error;
          signalVerifyStarted();
          throw error;
        }
        signalVerifyStarted();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('verification interrupted');
      },
    );
    worker = await f.runner(
      'alice',
      fakeDriver('codex', async ({ cwd }) => {
        await writeFile(join(cwd, 'tracked.txt'), 'candidate edit\n');
        await writeFile(join(cwd, 'candidate.txt'), 'preserved file\n');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', delivery: 'runner' },
        };
      }),
      { workerChecks: { prepare: vi.fn(async () => {}), verify }, publishArtifacts },
      ['worker'],
      { maxSlots: 1 },
    );
    await worker.step();
    await verifyStarted;
    expect(verifyError).toBeUndefined();
    await worker.stop();
    await worker.settle();
    expect(verify).toHaveBeenCalledOnce();
    expect(publishArtifacts).not.toHaveBeenCalled();

    // Slot directory and lease must be cleaned up after interruption.
    await expect(readFile(leasePath)).rejects.toHaveProperty('code', 'ENOENT');
    await expect(readFile(join(slotPath, 'candidate.txt'))).rejects.toHaveProperty(
      'code',
      'ENOENT',
    );

    // Task must NOT be completed and remote must NOT have candidate or task refs.
    expect(f.h.store.getTask(tenant, f.h.ids.a)?.state).not.toBe('completed');
    expect(await git(f.remoteUrl, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    expect(await git(f.remoteUrl, 'rev-parse', 'refs/heads/main')).toBe(baseSha);

    const pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    const receipt = await pool.readPreservedCandidate({
      scopeId: 'scope',
      runId: f.h.runId,
      taskId: f.h.ids.a,
      workAttempt: 0,
    });
    expect(receipt).not.toBeNull();
    expect(Value.Check(sharedDefinition('VerificationCandidateReceipt'), receipt)).toBe(true);
    expect(receipt!.durability).toBe('local_only');
    expect(await git(repo, 'rev-parse', `refs/heads/postbox/run-${f.h.runId}`)).toBe(baseSha);
    expect(receipt!.ref.startsWith('refs/postbox/candidates/')).toBe(true);
    expect(receipt!.candidate).toMatchObject({
      kind: 'candidate',
      scopeId: 'scope',
      runId: f.h.runId,
      taskId: f.h.ids.a,
      workAttempt: 0,
      baseSha,
      commitSha: capturedSha,
      treeSha: capturedTree,
    });
    expect(await git(repo, 'rev-parse', `${receipt!.ref}^{commit}`)).toBe(capturedSha);
    expect(await git(repo, 'rev-parse', `${receipt!.ref}^{tree}`)).toBe(capturedTree);
    expect(await git(repo, 'show', `${receipt!.ref}:tracked.txt`)).toBe('candidate edit');
    expect(await git(repo, 'show', `${receipt!.ref}:candidate.txt`)).toBe('preserved file');

    // Reuse the single slot for an unrelated job; candidate tree stays retrievable.
    const unrelated = f.h.publishFixtureWork('other', ['independent'], 'unrelated-after-interrupt');
    const grant = f.h.store.getSharedGrant(tenant, 'scope', 'pool-b')!;
    f.h.store.putSharedGrant({ ...grant, capabilities: [...grant.capabilities, 'independent'] });
    f.h.shared.credentials.find(({ id }) => id === 'other')!.capabilities.push('independent');
    const replacement = await f.runner(
      'bob',
      fakeDriver('codex', async ({ cwd }) => {
        expect(cwd).toBe(slotPath);
        await writeFile(join(cwd, 'other.txt'), 'unrelated\n');
        await git(cwd, 'add', 'other.txt');
        await git(cwd, 'commit', '-m', 'Unrelated work');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] },
        };
      }),
      { postboxHome },
      ['worker'],
      { maxSlots: 1, capabilities: ['independent'] },
    );
    await replacement.step();
    await replacement.settle();
    expect(f.h.store.getTask(tenant, unrelated)).toMatchObject({ state: 'completed' });
    await expect(
      pool.verifyPreservedCandidate({
        expected: receipt!.candidate,
        repoScope: 'owner/repo',
        repositoryId: '20',
      }),
    ).resolves.toEqual(receipt);
    expect(await git(repo, 'show', `${receipt!.ref}:candidate.txt`)).toBe('preserved file');
  } finally {
    await f.close();
  }
}, 30_000);

it('enforces candidate preservation immutability, identity binding, local-only durability, and owner-private receipt checks', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const repo = join(postboxHome, 'repos', 'owner', 'repo');
  try {
    const pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    const run = await pool.prepareRun({
      tenantId: 'scope',
      runId: 'run-immut',
      repoScope: 'owner/repo',
      remoteUrl: f.remoteUrl,
      baseBranch: 'main',
    });
    const baseSha = run.baseSha;
    const slot1 = await pool.claimWork({
      tenantId: 'scope',
      runId: 'run-immut',
      taskId: 'scope:task-immut',
      attempt: 0,
    });
    await writeFile(join(slot1.path, 'a.txt'), 'first candidate\n');
    const firstCommit = await pool.commitEdits(slot1);
    const firstReceipt = await pool.preserveCandidate(slot1, {
      expectedCommitSha: firstCommit,
      repositoryId: '20',
      originalProducerMemberId: 'member-1',
      originalProducerUserId: 'user-1',
      preservedAt: '2026-12-21T00:00:00.000Z',
    });
    expect(Value.Check(sharedDefinition('VerificationCandidateReceipt'), firstReceipt)).toBe(true);
    expect(firstReceipt.durability).toBe('local_only');
    expect(firstReceipt.ref).toMatch(/^refs\/postbox\/candidates\//);
    expect(firstReceipt.ref).not.toMatch(/refs\/heads\//);
    expect(firstReceipt.ref).not.toMatch(/refs\/postbox\/rescue\//);

    // Owner-private permissions on receipt file.
    const receiptFile = candidateReceiptPath(postboxHome, firstReceipt.candidate);
    const fileStat = await lstat(receiptFile);
    expect(fileStat.isFile()).toBe(true);
    expect(fileStat.mode & 0o077).toBe(0);

    // Idempotent repeat with identical identity returns the exact same receipt.
    await expect(
      pool.preserveCandidate(slot1, {
        expectedCommitSha: firstCommit,
        repositoryId: '20',
        originalProducerMemberId: 'member-1',
        originalProducerUserId: 'user-1',
        preservedAt: '2026-12-21T00:05:00.000Z',
      }),
    ).resolves.toEqual(firstReceipt);

    // Overwrite attempt with a DIFFERENT commit/tree for the same scoped attempt fails closed.
    await writeFile(join(slot1.path, 'a.txt'), 'second candidate\n');
    await git(slot1.path, 'add', 'a.txt');
    await git(slot1.path, 'commit', '-m', 'Different candidate commit');
    const secondCommit = await git(slot1.path, 'rev-parse', 'HEAD');
    const secondTree = await git(slot1.path, 'rev-parse', 'HEAD^{tree}');
    expect(secondCommit).not.toBe(firstCommit);

    const secondDigest = hash(
      canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: baseSha,
        files: [{ path: 'a.txt', digest: hash('second candidate\n'), mode: 'file' }],
      }),
    );
    await expect(
      preserveCandidateArtifact(
        postboxHome,
        repo,
        {
          ...firstReceipt.candidate,
          commitSha: secondCommit,
          treeSha: secondTree,
          sourceDigest: secondDigest,
        },
        { repositoryId: '20' },
      ),
    ).rejects.toThrow(/already preserved with a different identity/);

    // Original immutable ref and receipt MUST remain untouched.
    expect(await git(repo, 'rev-parse', `${firstReceipt.ref}^{commit}`)).toBe(firstCommit);
    expect(await git(repo, 'show', `${firstReceipt.ref}:a.txt`)).toBe('first candidate');
    expect(
      await pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: 'run-immut',
        taskId: 'scope:task-immut',
        workAttempt: 0,
      }),
    ).toEqual(firstReceipt);
    // Remote and integration branch remain untouched.
    expect(await git(f.remoteUrl, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
    expect(await git(repo, 'rev-parse', 'refs/heads/postbox/run-run-immut')).toBe(baseSha);

    // Identity confusion prevention: every mismatched field fails verification.
    const mismatches = [
      { scopeId: 'other-scope' },
      { runId: 'other-run' },
      { taskId: 'other-task' },
      { workAttempt: 1 },
      { originalProducerMemberId: 'member-other' },
      { originalProducerUserId: 'user-other' },
      { baseSha: '0'.repeat(40) },
      { commitSha: secondCommit },
      { treeSha: secondTree },
      { sourceDigest: 'f'.repeat(64) },
    ];
    for (const override of mismatches) {
      await expect(
        pool.verifyPreservedCandidate({
          expected: { ...firstReceipt.candidate, ...override },
          repoScope: 'owner/repo',
        }),
      ).rejects.toThrow();
    }

    // Tampered permissions (group/world readable) fail closed on read.
    await chmod(receiptFile, 0o644);
    await expect(
      pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: 'run-immut',
        taskId: 'scope:task-immut',
        workAttempt: 0,
      }),
    ).rejects.toThrow(/owner-private/);
    await chmod(receiptFile, 0o600);

    // Tampered receipt digest fails closed on read.
    const tampered = { ...firstReceipt, receiptDigest: 'e'.repeat(64) };
    await writeFile(receiptFile, JSON.stringify(tampered), { mode: 0o600 });
    await expect(
      pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: 'run-immut',
        taskId: 'scope:task-immut',
        workAttempt: 0,
      }),
    ).rejects.toThrow(/digest mismatch/);

    await pool.release(slot1, { interrupted: true });
  } finally {
    await f.close();
  }
}, 30_000);

it('rejects wrong expectedCommitSha, wrong supplied sourceDigest, and gitattributes normalization mismatch before ref or receipt', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const repo = join(postboxHome, 'repos', 'owner', 'repo');
  try {
    const pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    const run = await pool.prepareRun({
      tenantId: 'scope',
      runId: 'run-binding',
      repoScope: 'owner/repo',
      remoteUrl: f.remoteUrl,
      baseBranch: 'main',
    });
    const slot = await pool.claimWork({
      tenantId: 'scope',
      runId: 'run-binding',
      taskId: 'scope:task-binding',
      attempt: 0,
    });
    await writeFile(join(slot.path, 'note.txt'), 'committed content\n');
    const firstCommit = await pool.commitEdits(slot);

    // Wrong supplied sourceDigest must fail closed before writing any ref or receipt.
    await expect(
      pool.preserveCandidate(slot, {
        expectedCommitSha: firstCommit,
        repositoryId: '20',
        originalProducerMemberId: 'member-1',
        originalProducerUserId: 'user-1',
        sourceDigest: 'f'.repeat(64),
        preservedAt: '2026-12-21T00:00:00.000Z',
      }),
    ).rejects.toThrow(/source digest/i);
    expect(await git(repo, 'for-each-ref', '--format=%(refname)', 'refs/postbox/candidates/')).toBe(
      '',
    );
    expect(
      await pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: 'run-binding',
        taskId: 'scope:task-binding',
        workAttempt: 0,
      }),
    ).toBeNull();

    // HEAD moved after commitEdits: wrong expectedCommitSha must fail closed before writing any ref or receipt.
    await writeFile(join(slot.path, 'note.txt'), 'moved head\n');
    await git(slot.path, 'add', 'note.txt');
    await git(slot.path, 'commit', '-m', 'Moved HEAD');
    await expect(
      pool.preserveCandidate(slot, {
        expectedCommitSha: firstCommit,
        repositoryId: '20',
        originalProducerMemberId: 'member-1',
        originalProducerUserId: 'user-1',
        preservedAt: '2026-12-21T00:00:00.000Z',
      }),
    ).rejects.toThrow(/expected commit/i);
    expect(await git(repo, 'for-each-ref', '--format=%(refname)', 'refs/postbox/candidates/')).toBe(
      '',
    );
    expect(
      await pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: 'run-binding',
        taskId: 'scope:task-binding',
        workAttempt: 0,
      }),
    ).toBeNull();
    await pool.release(slot, { interrupted: true });

    // Verify clean checkout with .gitattributes EOL normalization fails closed before checks/ref/receipt.
    const verify = vi.fn(async () => {});
    const publishArtifacts = vi.fn(async () => {
      throw new Error('normalized mismatch must not publish');
    });
    const normWorker = await f.runner(
      'alice',
      fakeDriver('codex', async ({ cwd }) => {
        await writeFile(join(cwd, '.gitattributes'), '*.txt text eol=crlf\n');
        await writeFile(join(cwd, 'eol.txt'), 'line1\r\nline2\r\n');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', delivery: 'runner' },
        };
      }),
      { workerChecks: { prepare: vi.fn(async () => {}), verify }, publishArtifacts },
      ['worker'],
      { maxSlots: 1 },
    );
    await normWorker.step();
    await normWorker.settle();
    expect(verify).not.toHaveBeenCalled();
    expect(publishArtifacts).not.toHaveBeenCalled();
    expect(await git(repo, 'for-each-ref', '--format=%(refname)', 'refs/postbox/candidates/')).toBe(
      '',
    );
    expect(
      await pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: f.h.runId,
        taskId: f.h.ids.a,
        workAttempt: 0,
      }),
    ).toBeNull();
    expect(run.baseSha).toMatch(/^[a-f0-9]{40,64}$/);
  } finally {
    await f.close();
  }
}, 30_000);

it('refuses to adopt orphan ref, validates receipt before mutating refs, and prevents concurrent conflicting refs', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const repo = join(postboxHome, 'repos', 'owner', 'repo');
  try {
    const pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    const run = await pool.prepareRun({
      tenantId: 'scope',
      runId: 'run-orphan',
      repoScope: 'owner/repo',
      remoteUrl: f.remoteUrl,
      baseBranch: 'main',
    });
    const slot = await pool.claimWork({
      tenantId: 'scope',
      runId: 'run-orphan',
      taskId: 'scope:task-orphan',
      attempt: 0,
    });
    await writeFile(join(slot.path, 'file.txt'), 'orphan content\n');
    const commitA = await pool.commitEdits(slot);
    const treeA = await git(repo, 'rev-parse', `${commitA}^{tree}`);
    const manifestA = canonicalCrewPayload({
      repositoryId: '20',
      baseRevision: run.baseSha,
      files: [{ path: 'file.txt', digest: hash('orphan content\n'), mode: 'file' }],
    });
    const digestA = hash(manifestA);

    // Invalid preservedAt must fail BEFORE creating any Git ref.
    await expect(
      pool.preserveCandidate(slot, {
        expectedCommitSha: commitA,
        repositoryId: '20',
        originalProducerMemberId: 'member-1',
        originalProducerUserId: 'user-1',
        sourceDigest: digestA,
        preservedAt: 'not-a-timestamp',
      }),
    ).rejects.toThrow();
    expect(await git(repo, 'for-each-ref', '--format=%(refname)', 'refs/postbox/candidates/')).toBe(
      '',
    );

    // Create an orphan same-commit ref with NO receipt (simulating interrupted write/crash).
    const candidateA = {
      kind: 'candidate' as const,
      scopeId: 'scope',
      runId: 'run-orphan',
      taskId: 'scope:task-orphan',
      workAttempt: 0,
      originalProducerMemberId: 'member-1',
      originalProducerUserId: 'user-1',
      baseSha: run.baseSha,
      commitSha: commitA,
      treeSha: treeA,
      sourceDigest: digestA,
    };
    const orphanRef = `refs/postbox/candidates/scope/run-orphan/x-${hash('scope:task-orphan')}/a0/${commitA}`;
    await git(repo, 'update-ref', orphanRef, commitA, '0'.repeat(commitA.length));

    // Re-preserving with an altered producer MUST fail closed without creating a receipt or modifying the ref.
    await expect(
      preserveCandidateArtifact(
        postboxHome,
        repo,
        {
          ...candidateA,
          originalProducerMemberId: 'member-impostor',
        },
        { repositoryId: '20' },
      ),
    ).rejects.toThrow(/orphan|receipt/i);
    expect(
      await pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: 'run-orphan',
        taskId: 'scope:task-orphan',
        workAttempt: 0,
      }),
    ).toBeNull();
    expect(await git(repo, 'rev-parse', orphanRef)).toBe(commitA);

    // Concurrent creators with two different commits for the same scoped attempt must never strand two refs.
    const commitB = await (async () => {
      await writeFile(join(slot.path, 'file.txt'), 'competing content\n');
      await git(slot.path, 'add', 'file.txt');
      await git(slot.path, 'commit', '-m', 'Competing commit');
      return git(slot.path, 'rev-parse', 'HEAD');
    })();
    const treeB = await git(repo, 'rev-parse', `${commitB}^{tree}`);
    const digestB = hash(
      canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: run.baseSha,
        files: [{ path: 'file.txt', digest: hash('competing content\n'), mode: 'file' }],
      }),
    );
    const raceTaskId = 'scope:task-race';
    const raceA = {
      ...candidateA,
      taskId: raceTaskId,
    };
    const raceB = {
      ...candidateA,
      taskId: raceTaskId,
      commitSha: commitB,
      treeSha: treeB,
      sourceDigest: digestB,
    };
    const results = await Promise.allSettled([
      preserveCandidateArtifact(postboxHome, repo, raceA, { repositoryId: '20' }),
      preserveCandidateArtifact(postboxHome, repo, raceB, { repositoryId: '20' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const racePrefix = `refs/postbox/candidates/scope/run-orphan/x-${hash(raceTaskId)}/a0/`;
    const raceRefs = (await git(repo, 'for-each-ref', '--format=%(refname)', racePrefix))
      .split('\n')
      .filter(Boolean);
    expect(raceRefs).toHaveLength(1);
    await pool.release(slot, { interrupted: true });
  } finally {
    await f.close();
  }
}, 30_000);

it('binds successful runner receipt sourceDigest to canonical committed Git source and published artifact', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const repo = join(postboxHome, 'repos', 'owner', 'repo');
  const baseSha = await git(f.remoteUrl, 'rev-parse', 'refs/heads/main');
  try {
    const worker = await f.runner(
      'alice',
      fakeDriver('codex', async ({ cwd }) => {
        await writeFile(join(cwd, 'tracked.txt'), 'exact canonical edit\n');
        await writeFile(join(cwd, 'added.txt'), 'new file\n');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', delivery: 'runner' },
        };
      }),
      {
        workerChecks: {
          prepare: vi.fn(async () => {}),
          verify: vi.fn(async () => {}),
        },
      },
      ['worker'],
      { maxSlots: 1 },
    );
    await worker.step();
    await worker.settle();
    expect(f.h.store.getTask(tenant, f.h.ids.a)?.state).toBe('completed');
    const outcome = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes.at(-1)!;
    expect(outcome.outcome).toBe('completed');
    const sourceArtifact = outcome.artifacts.find((artifact) => artifact.kind === 'source');
    expect(sourceArtifact).toBeDefined();
    const pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
    const receipt = await pool.readPreservedCandidate({
      scopeId: 'scope',
      runId: f.h.runId,
      taskId: f.h.ids.a,
      workAttempt: 0,
    });
    expect(receipt).not.toBeNull();
    const independentCommittedDigest = hash(
      canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: baseSha,
        files: [
          { path: 'added.txt', digest: hash('new file\n'), mode: 'file' },
          { path: 'tracked.txt', digest: hash('exact canonical edit\n'), mode: 'file' },
        ],
      }),
    );
    expect(receipt!.candidate.sourceDigest).toBe(independentCommittedDigest);
    expect(outcome.sourceDigest).toBe(receipt!.candidate.sourceDigest);
    expect(sourceArtifact!.digest).toBe(receipt!.candidate.sourceDigest);
    const publishedResponse = await fetch(sourceArtifact!.uri);
    expect(publishedResponse.ok).toBe(true);
    expect(hash(await publishedResponse.text())).toBe(independentCommittedDigest);
    await expect(
      pool.verifyPreservedCandidate({
        expected: receipt!.candidate,
        repositoryPath: repo,
        repositoryId: '20',
      }),
    ).resolves.toEqual(receipt);
  } finally {
    await f.close();
  }
}, 30_000);

it.each(['fs.rename', 'git mv'] as const)(
  'preserves, verifies, publishes, and independently reviews a file rename (%s) as deletion + addition',
  async (mode) => {
    const f = await fixture();
    const postboxHome = join(f.h.root, 'alice');
    const repo = join(postboxHome, 'repos', 'owner', 'repo');
    const baseSha = await git(f.remoteUrl, 'rev-parse', 'refs/heads/main');
    const prepare = vi.fn(async () => {});
    const verify = vi.fn(async () => {});
    try {
      const worker = await f.runner(
        'alice',
        fakeDriver('codex', async ({ cwd }) => {
          if (mode === 'fs.rename') {
            await rename(join(cwd, 'tracked.txt'), join(cwd, 'moved.txt'));
          } else {
            await git(cwd, 'mv', 'tracked.txt', 'moved.txt');
          }
          return {
            kind: 'completed',
            sessionId: null,
            outcome: { outcome: 'completed', delivery: 'runner' },
          };
        }),
        { workerChecks: { prepare, verify } },
        ['worker'],
        { maxSlots: 1 },
      );
      await worker.step();
      await worker.settle();
      expect(verify, JSON.stringify(worker.events)).toHaveBeenCalledOnce();
      expect(f.h.store.getTask(tenant, f.h.ids.a)?.state).toBe('completed');
      const outcome = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes.at(-1)!;
      expect(outcome.outcome).toBe('completed');
      const sourceArtifact = outcome.artifacts.find((artifact) => artifact.kind === 'source');
      expect(sourceArtifact).toBeDefined();
      const expectedManifest = canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: baseSha,
        files: [
          { path: 'moved.txt', digest: hash('original\n'), mode: 'file' },
          { path: 'tracked.txt', digest: hash(''), mode: 'deleted' },
        ],
      });
      const expectedDigest = hash(expectedManifest);
      const pool = new WorktreeSlotPool({ postboxHome, maxSlots: 1 });
      const receipt = await pool.readPreservedCandidate({
        scopeId: 'scope',
        runId: f.h.runId,
        taskId: f.h.ids.a,
        workAttempt: 0,
      });
      expect(receipt).not.toBeNull();
      expect(receipt!.candidate.sourceDigest).toBe(expectedDigest);
      expect(outcome.sourceDigest).toBe(expectedDigest);
      expect(sourceArtifact!.digest).toBe(expectedDigest);
      const publishedResponse = await fetch(sourceArtifact!.uri);
      expect(publishedResponse.ok).toBe(true);
      expect(await publishedResponse.text()).toBe(expectedManifest);
      await expect(
        pool.verifyPreservedCandidate({
          expected: receipt!.candidate,
          repositoryPath: repo,
          repositoryId: '20',
        }),
      ).resolves.toEqual(receipt);

      const reviewer = await f.runner(
        'bob',
        fakeDriver('codex', async ({ cwd, prompt }) => {
          expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(receipt!.candidate.commitSha);
          expect(prompt).toContain('Independent runner verification passed');
          return {
            kind: 'completed',
            sessionId: null,
            outcome: { decision: 'SHIP', feedback: 'Verified rename deletion and addition.' },
          };
        }),
        { workerChecks: { prepare, verify } },
        ['reviewer'],
        { maxSlots: 1 },
      );
      await reviewer.step();
      await reviewer.settle();
      expect(verify, JSON.stringify(reviewer.events)).toHaveBeenCalledTimes(2);
      expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('ready');
    } finally {
      await f.close();
    }
  },
  30_000,
);

async function publishLegacyWork(
  f: Awaited<ReturnType<typeof fixture>>,
  options: {
    baseSha?: string;
    setupRemote?: () => Promise<string>;
    mutate: (clone: string) => Promise<void>;
    manifestFiles: Array<{ path: string; digest: string; mode: 'file' | 'executable' | 'deleted' }>;
    extraArtifacts?: Record<string, string | Buffer>;
  },
) {
  const baseSha = options.setupRemote
    ? await options.setupRemote()
    : (options.baseSha ?? (await git(f.remoteUrl, 'rev-parse', 'refs/heads/main')));
  const clone = join(f.h.root, `legacy-clone-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await git(f.h.root, 'clone', f.remoteUrl, clone);
  await git(clone, 'checkout', '-B', 'legacy-work', baseSha);
  await options.mutate(clone);
  await git(clone, 'add', '-A');
  await git(clone, 'commit', '-m', 'Legacy worker commit');
  const reviewedSha = await git(clone, 'rev-parse', 'HEAD');
  const branchRef = `refs/heads/postbox/${f.h.runId}/%${Buffer.from(f.h.ids.a).toString('base64url')}/a0`;
  await git(clone, 'push', 'origin', `HEAD:${branchRef}`);

  const manifest = canonicalCrewPayload({
    repositoryId: '20',
    baseRevision: baseSha,
    files: [...options.manifestFiles].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    ),
  });
  const sourceDigest = hash(manifest);
  const checks = [{ name: 'test', status: 'pass' as const }];
  const evidence = canonicalCrewPayload({
    kind: 'postbox-worktree',
    runId: f.h.runId,
    taskId: f.h.ids.a,
    attempt: 0,
    repositoryId: '20',
    baseSha,
    reviewedSha,
    sourceDigest,
    checks,
  });
  const evidenceDigest = hash(evidence);
  const prefix = `/work/${reviewedSha}`;
  f.artifacts.set(`${prefix}/manifest.json`, manifest);
  f.artifacts.set(`${prefix}/evidence.json`, evidence);
  for (const [rel, body] of Object.entries(options.extraArtifacts ?? {})) {
    f.artifacts.set(`${prefix}/${rel}`, body);
  }
  const invite = (await f.h.inbox('a', 'worker')).find(({ taskId }) => taskId === f.h.ids.a)!;
  const claimed = await f.h.request(
    'claim',
    f.h.claimInput('a', invite, 'legacy-claim'),
    tokens.contributor,
  );
  expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
  const assign = claimed.body as {
    sessionId: string;
    generation: number;
    assignmentId: string;
    attempt: number;
    token: string;
    processInstanceId: string;
  };
  const completed = await f.h.request(
    'outcome',
    {
      ...envelope('legacy-outcome'),
      runId: f.h.runId,
      sessionId: assign.sessionId,
      generation: assign.generation,
      taskId: f.h.ids.a,
      assignmentId: assign.assignmentId,
      attempt: assign.attempt,
      token: assign.token,
      processInstanceId: assign.processInstanceId,
      outcome: 'completed',
      sourceDigest,
      evidenceDigest,
      checks: checks.map((check) => ({ ...check, evidenceDigest })),
      artifacts: [
        {
          kind: 'source',
          uri: `${f.origin}${prefix}/manifest.json`,
          digest: sourceDigest,
          shareWithTaskIds: [f.h.ids.a],
        },
        {
          kind: 'evidence',
          uri: `${f.origin}${prefix}/evidence.json`,
          digest: evidenceDigest,
          shareWithTaskIds: [f.h.ids.a],
        },
      ],
    },
    tokens.contributor,
  );
  expect(completed.status, JSON.stringify(completed.body)).toBe(200);
  return { baseSha, reviewedSha, sourceDigest };
}

it('verifies already-published legacy rename manifest on review and reconciliation, SHIPs, and unblocks dependent', async () => {
  const f = await fixture();
  const prepare = vi.fn(async () => {});
  const verify = vi.fn(async () => {});
  try {
    const legacy = await publishLegacyWork(f, {
      mutate: async (clone) => {
        await rename(join(clone, 'tracked.txt'), join(clone, 'moved.txt'));
      },
      manifestFiles: [{ path: 'moved.txt', digest: hash('original\n'), mode: 'file' }],
      extraArtifacts: { 'moved.txt': 'original\n' },
    });
    expect(f.h.store.getTask(tenant, f.h.ids.a)?.state).toBe('completed');

    f.loseReviewResponses(2);
    const reviewer = await f.runner(
      'bob',
      fakeDriver('codex', async ({ cwd }) => {
        expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(legacy.reviewedSha);
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { decision: 'SHIP', feedback: 'Legacy rename manifest verified.' },
        };
      }),
      { workerChecks: { prepare, verify } },
      ['reviewer'],
      { maxSlots: 1 },
    );
    await reviewer.step();
    await reviewer.settle();
    expect(verify, JSON.stringify(reviewer.events)).toHaveBeenCalledOnce();
    expect(f.h.store.listReviewsForTask(f.h.ids.a)).toMatchObject([{ decision: 'SHIP' }]);
    await reviewer.stop();

    const replacement = await f.runner(
      'bob',
      fakeDriver('codex', async () => {
        throw new Error('accepted legacy review must reconcile without re-running driver');
      }),
      {
        postboxHome: join(f.h.root, 'legacy-reconcile-host'),
        workerChecks: { prepare, verify },
      },
      ['reviewer'],
      { maxSlots: 1 },
    );
    await replacement.step();
    await replacement.settle();
    expect(replacement.events).toContainEqual(
      expect.objectContaining({ event: 'publication_confirmed', taskId: f.h.ids.a }),
    );
    expect(
      await git(f.remoteUrl, 'rev-parse', '--verify', `refs/heads/postbox/run-${f.h.runId}`),
    ).toBe(legacy.reviewedSha);
    expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('ready');
  } finally {
    await f.close();
  }
}, 30_000);

it('rejects legacy rename manifest that omits an unrelated deletion on the pinned commit', async () => {
  const f = await fixture();
  const verify = vi.fn(async () => {});
  try {
    await publishLegacyWork(f, {
      setupRemote: async () => {
        await writeFile(join(f.repository, 'extra.txt'), 'extra\n');
        await git(f.repository, 'add', 'extra.txt');
        await git(f.repository, 'commit', '-m', 'Add extra file');
        const nextBase = await git(f.repository, 'rev-parse', 'HEAD');
        await git(f.repository, 'push', f.remoteUrl, 'HEAD:refs/heads/main');
        return nextBase;
      },
      mutate: async (clone) => {
        await rename(join(clone, 'tracked.txt'), join(clone, 'moved.txt'));
        await git(clone, 'rm', 'extra.txt');
      },
      manifestFiles: [{ path: 'moved.txt', digest: hash('original\n'), mode: 'file' }],
      extraArtifacts: { 'moved.txt': 'original\n' },
    });
    const reviewer = await f.runner(
      'bob',
      fakeDriver('codex', async () => {
        throw new Error('manifest omitting unrelated deletion must be rejected before review');
      }),
      { workerChecks: { prepare: vi.fn(async () => {}), verify } },
      ['reviewer'],
      { maxSlots: 1 },
    );
    await reviewer.step();
    await reviewer.settle();
    expect(verify).not.toHaveBeenCalled();
    expect(reviewer.events).toContainEqual(
      expect.objectContaining({ event: 'provider_result_rejected' }),
    );
    expect(f.h.store.listReviewsForTask(f.h.ids.a)).toEqual([]);
    expect(f.h.store.getTask(tenant, f.h.ids.b)?.state).toBe('blocked');
  } finally {
    await f.close();
  }
}, 30_000);

it('rejects direct preserveCandidateArtifact call with wrong sourceDigest (even with spoofed precomputedSourceDigest) before mutating refs or receipts', async () => {
  const f = await fixture();
  const postboxHome = join(f.h.root, 'alice');
  const repo = join(postboxHome, 'repos', 'owner', 'repo');
  const baseSha = await git(f.remoteUrl, 'rev-parse', 'refs/heads/main');
  try {
    await git(f.repository, 'checkout', '-B', 'bad-digest-test', baseSha);
    await writeFile(join(f.repository, 'tracked.txt'), 'real commit content\n');
    await git(f.repository, 'add', 'tracked.txt');
    await git(f.repository, 'commit', '-m', 'Candidate commit');
    const commitSha = await git(f.repository, 'rev-parse', 'HEAD');
    const treeSha = await git(f.repository, 'rev-parse', `${commitSha}^{tree}`);
    await mkdir(repo, { recursive: true });
    await git(f.repository, 'clone', '--bare', f.repository, repo);

    const bogusDigest = hash('unrelated manifest');
    const badCandidate = {
      kind: 'candidate' as const,
      scopeId: 'scope',
      runId: f.h.runId,
      taskId: f.h.ids.a,
      workAttempt: 0,
      originalProducerMemberId: 'member-a',
      originalProducerUserId: 'user-a',
      baseSha,
      commitSha,
      treeSha,
      sourceDigest: bogusDigest,
    };
    const forgedOptions = {
      repositoryId: '20',
      precomputedSourceDigest: bogusDigest,
    } as { repositoryId: string };
    await expect(
      preserveCandidateArtifact(postboxHome, repo, badCandidate, forgedOptions),
    ).rejects.toThrow(/source digest/i);
    const refs = (
      await git(repo, 'for-each-ref', '--format=%(refname)', 'refs/postbox/candidates/')
    )
      .split('\n')
      .filter(Boolean);
    expect(refs).toEqual([]);
    await expect(lstat(candidateReceiptPath(postboxHome, badCandidate))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await f.close();
  }
}, 30_000);
