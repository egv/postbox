import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { SharedRunner, type TurnkeyRunnerOptions } from '../../src/adapters/shared-runner';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { coordinationHarness } from '../helpers/shared-026.coordination';
import { inProcessApp, inProcessFetch } from '../helpers/in-process-fetch';
import { tenant, tokens } from '../helpers/shared-026';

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

async function runWork(runner: SharedRunner) {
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
  await runner.settle();
}

// Deliberately independent of the large runner execution suite; all HTTP uses injection.
async function fixture() {
  const h = await coordinationHarness('memory', false, { inProcess: true });
  const repository = join(h.root, 'seed');
  const remoteUrl = join(h.root, 'remote.git');
  const postboxHome = join(h.root, 'worker');
  await mkdir(repository);
  await git(repository, 'init', '-b', 'main');
  await writeFile(join(repository, 'tracked.txt'), 'original\n');
  await git(repository, 'add', '.');
  await git(repository, 'commit', '-m', 'Initial version');
  await git(h.root, 'clone', '--bare', repository, remoteUrl);
  const credentialFile = join(h.root, 'worker-token');
  await writeFile(credentialFile, tokens.contributor, { mode: 0o600 });
  const artifacts = new Map<string, Buffer | string>();
  const artifactRoute = inProcessFetch(async (request) => {
    const value = artifacts.get(decodeURI(new URL(request.url).pathname));
    return new Response(value === undefined ? null : new Uint8Array(Buffer.from(value)), {
      status: value === undefined ? 404 : 200,
    });
  });
  h.services.config.shared!.artifactOrigins!.push(artifactRoute.origin);
  const publishArtifacts: NonNullable<TurnkeyRunnerOptions['publishArtifacts']> = async (
    source,
  ) => {
    const prefix = `/work/${source.reviewedSha}`;
    for (const [path, content] of source.files) artifacts.set(`${prefix}/${path}`, content);
    artifacts.set(`${prefix}/manifest.json`, source.manifest);
    artifacts.set(`${prefix}/evidence.json`, source.evidence);
    return {
      sourceUri: `${artifactRoute.origin}${prefix}/manifest.json`,
      evidenceUri: `${artifactRoute.origin}${prefix}/evidence.json`,
    };
  };
  const app = buildApp(h.services);
  const coordinator = inProcessApp(app);
  registerPoolJoinRoutes(
    app,
    new PoolInvitesService({
      coordinatorUrl: coordinator.origin,
      binaryBaseUrl: artifactRoute.origin,
      clock: h.clock,
      store: h.store,
      bus: h.services.bus,
      wakeup: h.services.wakeup,
      shared: h.shared,
      publicationRemote: () => remoteUrl,
      verifyGitHubIdentity: async () => null,
    }),
  );
  await app.ready();
  const runners: SharedRunner[] = [];
  function runner(
    executeTurn: ProviderDriver['executeTurn'],
    extra: Partial<TurnkeyRunnerOptions> = {},
  ) {
    const value = new SharedRunner(
      {
        coordinatorUrl: coordinator.origin,
        credentialFile,
        scopeId: 'scope',
        hostId: 'retry-worker',
        agentId: 'retry-worker',
        capabilities: ['typescript'],
        maxConcurrent: 1,
        workspaces: [
          {
            id: 'workspace-a',
            root: join(postboxHome, 'worktrees', 'owner', 'repo', 'slot-1'),
            repositoryId: '20',
            isolation: 'isolated',
          },
        ],
        artifactOrigins: [artifactRoute.origin],
        profiles: [
          {
            role: 'worker',
            provider: 'codex',
            transport: 'cli',
            executable: process.execPath,
            args: [],
            allowedEnvKeys: [],
          },
        ],
      },
      {
        now: () => h.clock.now().getTime(),
        turnkey: {
          postboxHome,
          repoScope: 'owner/repo',
          remoteUrl,
          baseBranch: 'main',
          publishArtifacts,
          driver: {
            id: 'codex',
            detect: async () => process.execPath,
            executeTurn,
            classifyQuotaError: () => null,
          },
          ...extra,
        },
      },
    );
    runners.push(value);
    return value;
  }
  return {
    h,
    runner,
    postboxHome,
    async close() {
      await Promise.all(runners.map((value) => value.stop()));
      try {
        await app.close();
        await h.close();
      } finally {
        coordinator.close();
        artifactRoute.close();
      }
    },
  };
}

it.each(['same runner', 'restarted runner'])(
  'restores saved edits on automatic retry with the %s',
  async (mode) => {
    const f = await fixture();
    try {
      const checks = { prepare: vi.fn(async () => {}), verify: vi.fn(async () => {}) };
      const turn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd, prompt }) => {
        expect(prompt).toContain('The previous attempt was restored as uncommitted edits');
        expect(await readFile(join(cwd, 'tracked.txt'), 'utf8')).toBe('preserved edit\n');
        expect(await readFile(join(cwd, 'rescued.txt'), 'utf8')).toBe('preserved new file\n');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'completed', delivery: 'runner' },
        };
      });
      turn.mockImplementationOnce(async ({ cwd }) => {
        await writeFile(join(cwd, 'tracked.txt'), 'preserved edit\n');
        await writeFile(join(cwd, 'rescued.txt'), 'preserved new file\n');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: { outcome: 'failed', note: 'tests failed' },
        };
      });
      const initial = f.runner(turn, { workerChecks: checks });
      await runWork(initial);
      expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ attempt: 1, state: 'ready' });
      expect(initial.events).not.toContainEqual(
        expect.objectContaining({ event: 'report_unknown_or_rejected' }),
      );
      expect(initial.events).toContainEqual(expect.objectContaining({ event: 'acknowledged' }));
      const original = structuredClone(
        f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes[0],
      );
      const repo = join(f.postboxHome, 'repos', 'owner', 'repo');
      const ref = `refs/postbox/rescue/${f.h.runId}/%${Buffer.from(f.h.ids.a).toString('base64url')}/0`;
      const rescueSha = await git(repo, 'rev-parse', ref);
      let retry = initial;
      if (mode === 'restarted runner') {
        await initial.stop();
        retry = f.runner(turn, { workerChecks: checks });
      }
      await runWork(retry);
      expect(turn, JSON.stringify(retry.events)).toHaveBeenCalledTimes(2);
      expect(checks.prepare).toHaveBeenCalledTimes(2);
      expect(checks.verify).toHaveBeenCalledOnce();
      expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({
        attempt: 1,
        state: 'completed',
      });
      const outcomes = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes;
      expect(outcomes[0]).toEqual(original);
      expect(outcomes).toMatchObject([
        { attempt: 0, outcome: 'failed' },
        { attempt: 1, outcome: 'completed' },
      ]);
      expect(await git(repo, 'rev-parse', ref)).toBe(rescueSha);
    } finally {
      await f.close();
    }
  },
);

it.each(['manual retry', 'replaced rescue ref'])(
  'does not automatically restore edits for a %s',
  async (mode) => {
    const f = await fixture();
    try {
      const observed: string[] = [];
      const turn = vi.fn<ProviderDriver['executeTurn']>(async ({ cwd }) => {
        observed.push(await readFile(join(cwd, 'tracked.txt'), 'utf8'));
        await writeFile(join(cwd, 'tracked.txt'), 'unapproved edits\n');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: {
            outcome: 'failed',
            note: mode === 'manual retry' ? 'index.lock' : 'tests failed',
          },
        };
      });
      const runner = f.runner(turn);
      await runWork(runner);
      const { runId, ids, services } = f.h;
      if (mode === 'manual retry') {
        await new FactoryOperatorService(services).execute(
          'factory_task_retry',
          tokens.operator,
          { runId, taskId: ids.a, guidance: 'Start clean' },
          'manual-retry',
        );
      } else {
        const repo = join(f.postboxHome, 'repos', 'owner', 'repo');
        const ref = `refs/postbox/rescue/${runId}/%${Buffer.from(ids.a).toString('base64url')}/0`;
        // Same task, tree and parent, but a different commit than the runner saved.
        const other = await git(
          repo,
          'commit-tree',
          ref + '^{tree}',
          '-p',
          ref + '^',
          '-m',
          'Replacement',
        );
        await git(repo, 'update-ref', ref, other);
      }
      await runWork(runner);
      expect(observed).toEqual(['original\n', 'original\n']);
      expect(turn.mock.calls[1]![0].prompt).not.toContain('restored as uncommitted edits');
      expect(f.h.store.getTask(tenant, ids.a)).toMatchObject({
        attempt: 1,
        state: mode === 'manual retry' ? 'failed' : 'needs_human',
      });
    } finally {
      await f.close();
    }
  },
);

it('replays the released worker acknowledgement before submitting one blocker change request', async () => {
  const f = await fixture();
  const dispatch = globalThis.fetch;
  const invitation = f.h.metadata.coordination.invitations[0]!;
  const calls: string[] = [];
  const acks: string[] = [];
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const response = await dispatch(request.clone());
    if (path.endsWith('/inbox/ack')) {
      const body = await request.text();
      if (!JSON.parse(body).messageIds.includes(invitation.messageId)) return response;
      calls.push('ack');
      acks.push(body);
      if (response.ok && acks.length <= 2) throw new Error('lost acknowledgement');
    }
    if (path.endsWith('/changes/request')) calls.push('change');
    return response;
  });
  try {
    const blocker = {
      classification: 'in_scope_prerequisite',
      reason: 'Prepare the missing fixture',
      affectedTaskIds: [f.h.ids.a],
      evidenceDigest: 'a'.repeat(64),
    };
    const turn = vi.fn<ProviderDriver['executeTurn']>(async () => ({
      kind: 'completed',
      sessionId: null,
      outcome: { outcome: 'failed', note: 'tests failed', blocker },
    }));
    const runner = f.runner(turn);
    await runWork(runner);
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ attempt: 0, state: 'failed' });
    expect(calls).toEqual(['ack', 'ack']);
    await runWork(runner);
    await runWork(runner);
    expect(calls).toEqual(['ack', 'ack', 'ack', 'change']);
    expect(new Set(acks).size).toBe(1);
    expect(turn).toHaveBeenCalledOnce();
    const coordination = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!;
    expect(coordination.invitations[0]).toMatchObject({ state: 'claimed' });
    expect(coordination.outcomes).toMatchObject([{ attempt: 0, outcome: 'failed', blocker }]);
    expect(
      f.h.store.listCrewRecords(tenant, f.h.runId).filter((r) => r.kind === 'request'),
    ).toMatchObject([{ payload: { blocker } }]);
  } finally {
    transport.mockRestore();
    await f.close();
  }
});

it('keeps empty delivery failed on attempt zero after exactly two provider calls', async () => {
  const f = await fixture();
  try {
    const turn = vi.fn<ProviderDriver['executeTurn']>(async () => ({
      kind: 'completed',
      sessionId: null,
      outcome: {
        outcome: 'completed',
        delivery: 'runner',
        checks: [{ name: 'test', status: 'pass' }],
      },
    }));
    const worker = f.runner(turn);
    for (let i = 0; i < 3; i++) await runWork(worker);
    expect(turn).toHaveBeenCalledTimes(2);
    expect(turn.mock.calls[1]![0].prompt).toContain('NO_COMMITS_PRODUCED');
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ attempt: 0, state: 'failed' });
    expect(f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes).toMatchObject([
      { attempt: 0, outcome: 'failed', note: 'worker produced no edits' },
    ]);
  } finally {
    await f.close();
  }
});

it('retains actionable failure categories at attempt zero without leaking provider text', async () => {
  const f = await fixture();
  try {
    const turn = vi.fn<ProviderDriver['executeTurn']>(async () => ({
      kind: 'completed',
      sessionId: null,
      outcome: {
        outcome: 'failed',
        note: 'index.lock permission denied; missing plugin dependencies; Bearer private-token',
      },
    }));
    const worker = f.runner(turn);
    await runWork(worker);
    await runWork(worker);
    expect(turn).toHaveBeenCalledOnce();
    expect(f.h.store.getTask(tenant, f.h.ids.a)).toMatchObject({ attempt: 0, state: 'failed' });
    const record = f.h.store.getSharedRun(tenant, f.h.runId)!.coordination!.outcomes[0]!;
    expect(record.note).toContain('Git index');
    expect(record.note).toContain('dependencies');
    expect(record.note).not.toContain('private-token');
    const board = f.h.services.missionControl.getBoard(tenant, f.h.runId, new Set(['scope']));
    expect(board.tasks.find((task) => task.taskId === f.h.ids.a)?.failureReason).toBe(record.note);
  } finally {
    await f.close();
  }
});
