import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  computeInputsDigest,
  computeProfileDigest,
  type ApprovedProfileManifest,
} from '../src/adapters/verification-profiles';
import { deriveEffectiveVerificationPolicy } from '../src/domain/placement-rules';
import { canonicalCrewPayload } from '../src/store/store';
import {
  computeCommittedSourceDigest,
  resolveCommittedTreeSha,
} from '../src/adapters/candidate-preservation';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPoolBridge } from '../src/cli/pool-mcp';
import { loadConfig } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import type { SharedConfiguration, SharedCredential } from '../src/domain/shared';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { buildServices } from '../src/services/container';
import { PoolInvitesService } from '../src/services/pool-invites';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import {
  poolInviteContract,
  type PoolInviteCreated,
  type PoolJoinResult,
} from '../src/contracts/runner-pool';
import {
  envelope,
  hash,
  paths,
  registerInput,
  scopeInput,
  tenant,
  tokens,
} from './helpers/shared-026';
import { coordinationHarness, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness } from './helpers/shared-026.github';
import { inProcessApp } from './helpers/in-process-fetch';

const createInput = {
  repoScope: 'Owner/Repo',
  allowedRoles: ['dev', 'reviewer', 'qa'],
  maxSlotsCeiling: 2,
  expiresInSeconds: 30,
};
const contributorInput = {
  githubToken: 'test-github-token',
  hostId: 'host-id',
  hostLabel: 'Test laptop',
  providers: ['claude-code', 'codex'],
  maxSlots: 4,
  ramAvailableMb: 4200,
};

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function poolCoordination(kind: 'memory' | 'sqlite') {
  const h = await coordinationHarness(kind, false, { inProcess: true });
  cleanup.push(h.close);
  async function open(remote?: string, publicationBaseBranch?: string) {
    const database = kind === 'sqlite' ? new Database(h.dbPath) : undefined;
    const store = database ? new SqliteStore(h.dbPath, () => database) : h.store;
    const services = buildServices(h.services.config, store, h.clock);
    const app = buildApp(services);
    const route = inProcessApp(app);
    registerPoolJoinRoutes(
      app,
      new PoolInvitesService({
        coordinatorUrl: route.origin,
        binaryBaseUrl: 'https://artifacts.example/releases',
        verifyGitHubIdentity: async () => null,
        shared: h.shared,
        clock: h.clock,
        store,
        database,
        bus: services.bus,
        wakeup: services.wakeup,
        ...(remote && { publicationRemote: () => remote }),
        publicationBaseBranch,
      }),
    );
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      route.close();
      await app.close();
      if (database) store.close();
    };
    cleanup.push(close);
    const posting = (token: string, url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload });
    return { app, database, posting, close, origin: route.origin };
  }
  async function finishWork(requestId = 'work', taskId = h.ids.a, which: 'a' | 'b' = 'a') {
    const invitation = (await h.inbox(which, 'worker')).find((invite) => invite.taskId === taskId)!;
    const claim = await h.claim(which, invitation, `${requestId}-claim`);
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const work = claim.body as unknown as Assignment;
    const outcome = await h.outcomeInput(work, `${requestId}-outcome`);
    if (taskId !== h.ids.a) {
      for (const artifact of outcome.artifacts) artifact.shareWithTaskIds = [taskId];
    }
    const reply = await h.request(
      'outcome',
      outcome,
      which === 'a' ? tokens.contributor : tokens.other,
    );
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return work;
  }
  async function claimReview(taskId = h.ids.a) {
    const invite = (await h.inbox('b', 'reviewer')).find((item) => item.taskId === taskId)!;
    const result = await h.claim('b', invite, `review-${taskId}`);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body as unknown as Assignment;
  }
  return { h, open, finishWork, claimReview };
}

async function publicationRepository(root: string, runId: string) {
  const work = pathJoin(root, 'publication-work');
  const remote = pathJoin(root, 'publication-remote.git');
  const branch = `postbox/run-${runId}`;
  await mkdir(work);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Publication test',
        '-c',
        'user.email=postbox@example.test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false },
    ).trim();
  git('init', '--bare', '-b', 'main', remote);
  git('init', '-b', 'main');
  function commit(message: string) {
    git('commit', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  }
  const base = commit('base');
  const reviewed = commit('first task');
  git('checkout', '--detach', base);
  const sibling = commit('second task');
  git('checkout', '--detach', reviewed);
  git('merge', '--no-ff', '--no-edit', sibling);
  const merged = git('rev-parse', 'HEAD');
  return {
    remote,
    branch,
    base,
    reviewed,
    sibling,
    merged,
    publishBaseBranches() {
      git('push', remote, `${base}:refs/heads/main`, `${sibling}:refs/heads/release`);
    },
    advanceMain() {
      git('push', remote, `${sibling}:refs/heads/main`);
      return sibling;
    },
    publish(sha: string, force = false) {
      git('push', remote, `${force ? '+' : ''}${sha}:refs/heads/${branch}`);
    },
  };
}

describe.each(['memory', 'sqlite'] as const)('%s pool coordinator gates', (kind) => {
  it('verifies the first run base against remote HEAD and keeps it after main advances', async () => {
    const f = await poolCoordination(kind);
    const git = await publicationRepository(f.h.root, f.h.runId);
    git.publishBaseBranches();
    let pool = await f.open(git.remote);
    const { path: endpoint } = poolInviteContract.gitState;
    const session = {
      scopeId: 'scope',
      runId: f.h.runId,
      sessionId: f.h.a.sessionId,
      generation: f.h.a.generation,
    };
    for (const invalid of [
      { baseBranch: 'release', baseSha: git.sibling },
      { baseBranch: 'main', baseSha: '1'.repeat(40) },
    ]) {
      const rejected = await pool.posting(tokens.contributor, endpoint, {
        ...session,
        ...invalid,
        action: 'pin_run',
      });
      expect(rejected.statusCode, rejected.body).toBe(409);
      const current = await pool.posting(tokens.contributor, endpoint, {
        ...session,
        action: 'get',
      });
      expect(current.statusCode, current.body).toBe(200);
      expect(current.json().run).toBeNull();
    }
    const invitation = (await f.h.inbox('a', 'worker')).find(({ taskId }) => taskId === f.h.ids.a)!;
    const claim = await f.h.claim('a', invitation, 'git-state-valid-claim');
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const remoteBase = { baseBranch: 'main', baseSha: git.base };
    const pin = await pool.posting(tokens.contributor, endpoint, {
      ...session,
      ...remoteBase,
      action: 'pin_run',
    });
    expect(pin.statusCode, pin.body).toBe(200);
    expect(pin.json().run).toEqual({
      ...remoteBase,
      integrationBranch: git.branch,
      integrationSha: remoteBase.baseSha,
    });

    const advancedSha = git.advanceMain();
    if (kind === 'sqlite') {
      await pool.close();
      pool = await f.open(git.remote);
    }
    const repin = await pool.posting(tokens.other, endpoint, {
      ...session,
      sessionId: f.h.b.sessionId,
      generation: f.h.b.generation,
      baseBranch: 'main',
      baseSha: advancedSha,
      action: 'pin_run',
    });
    expect(repin.statusCode, repin.body).toBe(200);
    expect(repin.json().run).toEqual({
      ...remoteBase,
      integrationBranch: git.branch,
      integrationSha: remoteBase.baseSha,
    });
  });

  it('requires the coordinator-configured branch for a new pin when it differs from HEAD', async () => {
    const f = await poolCoordination(kind);
    const git = await publicationRepository(f.h.root, f.h.runId);
    git.publishBaseBranches();
    const pool = await f.open(git.remote, 'refs/heads/release');
    const pin = {
      scopeId: 'scope',
      runId: f.h.runId,
      sessionId: f.h.a.sessionId,
      generation: f.h.a.generation,
      action: 'pin_run',
    };
    const { path: endpoint } = poolInviteContract.gitState;
    const rejected = await pool.posting(tokens.contributor, endpoint, {
      ...pin,
      baseBranch: 'main',
      baseSha: git.base,
    });
    expect(rejected.statusCode, rejected.body).toBe(409);
    const remoteBase = { baseBranch: 'release', baseSha: git.sibling };
    const accepted = await pool.posting(tokens.contributor, endpoint, { ...pin, ...remoteBase });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().run).toEqual({
      ...remoteBase,
      integrationBranch: git.branch,
      integrationSha: remoteBase.baseSha,
    });
  });

  it('returns previous-attempt Git evidence only to the holder of the matching rework lease', async () => {
    const f = await poolCoordination(kind);
    const git = await publicationRepository(f.h.root, f.h.runId);
    git.publishBaseBranches();
    let pool = await f.open(git.remote);
    const { path: endpoint, tool } = poolInviteContract.gitState;
    const invitation = (await f.h.inbox('a', 'worker')).find(({ taskId }) => taskId === f.h.ids.a)!;
    const claim = await f.h.claim('a', invitation, 'git-state-claim');
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const work = claim.body as unknown as Assignment;
    const {
      runId,
      sessionId,
      generation,
      assignmentId,
      processInstanceId,
      token,
      taskId,
      attempt,
    } = work;
    const session = { scopeId: 'scope', runId, sessionId, generation };
    const { base: baseSha, reviewed: reviewedSha } = git;
    const remoteBase = { baseBranch: 'main', baseSha };
    const pin = await pool.posting(tokens.contributor, endpoint, {
      ...session,
      ...remoteBase,
      action: 'pin_run',
    });
    expect(pin.statusCode, pin.body).toBe(200);
    expect(pin.json().run).toEqual({
      ...remoteBase,
      integrationBranch: git.branch,
      integrationSha: remoteBase.baseSha,
    });
    const outcome = await f.h.outcomeInput(work, 'git-state-outcome');
    const record = await pool.posting(tokens.contributor, endpoint, {
      ...session,
      assignmentId,
      processInstanceId,
      token,
      taskId,
      attempt,
      baseSha,
      reviewedSha,
      sourceDigest: outcome.sourceDigest,
      action: 'record_attempt',
    });
    expect(record.statusCode, record.body).toBe(200);
    const competitor = {
      ...session,
      sessionId: f.h.b.sessionId,
      generation: f.h.b.generation,
    };
    const finished = await f.h.request('outcome', outcome, tokens.contributor);
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
    const review = await f.claimReview();
    const verdict = await pool.posting(
      tokens.other,
      paths.review!,
      await f.h.reviewInput(review, 'NEEDS_WORK'),
    );
    expect(verdict.statusCode, verdict.body).toBe(200);
    if (kind === 'sqlite') {
      await pool.close();
      pool = await f.open(git.remote);
    }
    const runOnly = { ...competitor, action: 'get' };
    const runState = await pool.posting(tokens.other, endpoint, runOnly);
    expect(runState.statusCode, runState.body).toBe(200);
    expect(runState.json()).toEqual({
      run: { ...remoteBase, integrationBranch: git.branch, integrationSha: remoteBase.baseSha },
      preparationRequirements: [],
      previousReviewedSha: null,
      previousEvidence: null,
    });
    const mixed = await pool.posting(tokens.other, endpoint, { ...runOnly, taskId, attempt: 1 });
    expect(mixed.statusCode, mixed.body).toBe(400);
    const unassigned = {
      ...competitor,
      action: 'get_rework',
      assignmentId,
      processInstanceId,
      token,
      taskId,
      attempt: 1,
    };
    const denied = await pool.posting(tokens.other, endpoint, unassigned);
    expect(denied.json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });

    const credential = pathJoin(f.h.root, 'git-state-credential');
    await writeFile(credential, tokens.other, { mode: 0o600 });
    const bridge = createPoolBridge(new URL(pool.origin), credential);
    const client = new Client({ name: 'git-state-test', version: '1.0' });
    const [connection, server] = InMemoryTransport.createLinkedPair();
    cleanup.push(
      () => bridge.close(),
      () => client.close(),
    );
    await bridge.connect(server);
    await client.connect(connection);
    expect(await client.callTool({ name: tool, arguments: unassigned })).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('"code":"STALE_ASSIGNMENT"') }],
    });

    f.h.clock.advanceMs(45_000);
    const rework = (await f.h.inbox('b', 'worker')).find((invite) => invite.taskId === taskId)!;
    const accepted = await pool.posting(
      tokens.other,
      paths.claim!,
      f.h.claimInput('b', rework, 'git-state-rework-claim'),
    );
    expect(accepted.statusCode, accepted.body).toBe(200);
    const replacement = accepted.json<Assignment>();
    expect(replacement.attempt).toBe(1);
    const get = {
      ...unassigned,
      assignmentId: replacement.assignmentId,
      processInstanceId: replacement.processInstanceId,
      token: replacement.token,
    };
    for (const stale of [
      { generation: replacement.generation + 1 },
      { taskId: f.h.ids.b },
      { attempt: 2 },
    ]) {
      const response = await pool.posting(tokens.other, endpoint, { ...get, ...stale });
      expect(response.json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    }
    const previous = await pool.posting(tokens.other, endpoint, get);
    expect(previous.statusCode, previous.body).toBe(200);
    expect(previous.json()).toEqual({
      run: { ...remoteBase, integrationBranch: git.branch, integrationSha: remoteBase.baseSha },
      preparationRequirements: [],
      previousAttempt: 0,
      previousReviewedSha: reviewedSha,
      previousEvidence: { sourceDigest: outcome.sourceDigest, artifacts: outcome.artifacts },
    });
    expect(await client.callTool({ name: tool, arguments: get })).toMatchObject({
      content: [{ type: 'text', text: JSON.stringify(previous.json()) }],
    });
  });

  it.each([
    'preferred claims',
    'window expires',
    'session expires',
    'session replaced',
    'busy',
    'quota',
  ] as const)('gates competitor-first rework until %s', async (ending) => {
    const f = await poolCoordination(kind);
    const pool = await f.open();
    const work = await f.finishWork();
    const review = await f.claimReview();
    const result = await pool.posting(
      tokens.other,
      paths.review!,
      await f.h.reviewInput(review, 'NEEDS_WORK'),
    );
    expect(result.statusCode, result.body).toBe(200);
    const invitation = (await f.h.inbox('b', 'worker')).find(
      ({ taskId }) => taskId === work.taskId,
    )!;
    expect(invitation.attempt).toBe(1);
    const competitor = f.h.claimInput('b', invitation, 'competitor-first');
    const refused = await pool.posting(tokens.other, paths.claim!, competitor);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toMatchObject({
      code: 'FORBIDDEN',
      correlationId: competitor.correlationId,
    });

    const preferred = f.h.store.getSharedSession(tenant, work.sessionId)!;
    if (ending === 'preferred claims') {
      const response = await pool.posting(
        tokens.contributor,
        paths.claim!,
        f.h.claimInput('a', invitation, 'preferred-claim'),
      );
      expect(response.statusCode, response.body).toBe(200);
      return;
    }
    if (ending === 'window expires') f.h.clock.advanceMs(45_000);
    if (ending === 'session expires')
      f.h.store.putSharedSession({ ...preferred, expiresAt: f.h.clock.now().toISOString() });
    if (ending === 'session replaced') {
      const register = await pool.posting(tokens.contributor, paths.host_register!, {
        ...registerInput('replacement-worker'),
        bootId: 'new-worker-boot',
        workspaceIds: ['workspace-a', 'workspace-control'],
      });
      expect(register.statusCode, register.body).toBe(200);
    }
    if (ending === 'busy' || ending === 'quota') {
      const id = f.h.publishFixtureWork('affinity-extra');
      const extra = (await f.h.inbox('a', 'worker')).find(({ taskId }) => taskId === id)!;
      const active = await f.h.claim('a', extra, 'affinity-extra');
      expect(active.status, JSON.stringify(active.body)).toBe(200);
      if (ending === 'quota') {
        f.h.store.putSharedSession({ ...preferred, provider: 'claude-code' });
        const { assignmentId, taskId, attempt, processInstanceId, sessionId, generation, token } =
          active.body;
        const quota = await pool.posting(tokens.contributor, poolInviteContract.quotaRelease.path, {
          scopeId: 'scope',
          runId: f.h.runId,
          assignmentId,
          taskId,
          attempt,
          processInstanceId,
          sessionId,
          generation,
          token,
          provider: 'claude-code',
          resetsAt: new Date(f.h.clock.now().getTime() + 60_000).toISOString(),
        });
        expect(quota.statusCode, quota.body).toBe(200);
      }
    }
    const accepted = await pool.posting(tokens.other, paths.claim!, competitor);
    expect(accepted.statusCode, accepted.body).toBe(200);
  });

  it('holds dependent claims and reconciles only a durable SHIP through a new session', async () => {
    const f = await poolCoordination(kind);
    const git = await publicationRepository(f.h.root, f.h.runId);
    let pool = await f.open(git.remote);
    const { path: publication, tool } = poolInviteContract.publication;
    const { scopeId, sessionId, generation } = f.h.b;
    const session = { scopeId, sessionId, generation };
    const pending = { ...session, action: 'pending' };
    await f.finishWork();
    const review = await f.claimReview();
    const verdict = await f.h.reviewInput(review);
    const target = {
      ...session,
      runId: review.runId,
      taskId: review.taskId,
      attempt: review.attempt,
      sourceDigest: review.sourceDigest,
      reviewedSha: git.reviewed,
    };
    const intent = {
      ...target,
      action: 'intent',
      assignmentId: review.assignmentId,
      processInstanceId: review.processInstanceId,
      token: review.token,
      baseSha: git.base,
    };
    const create = await pool.posting(tokens.other, publication, intent);
    expect(create.statusCode, create.body).toBe(200);
    expect((await pool.posting(tokens.other, publication, intent)).json()).toEqual(create.json());
    const changedSha = await pool.posting(tokens.other, publication, {
      ...intent,
      reviewedSha: 'c'.repeat(40),
    });
    expect(changedSha.json()).toMatchObject({ code: 'CONFLICT' });
    const earlyConfirm = await pool.posting(tokens.other, publication, {
      ...target,
      action: 'confirm',
      integratedSha: intent.reviewedSha,
    });
    expect(earlyConfirm.json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    expect((await pool.posting(tokens.other, publication, pending)).json()).toEqual({
      publications: [],
    });
    const rejected = await pool.posting(tokens.other, paths.review!, {
      ...verdict,
      sourceDigest: hash('stale'),
    });
    expect(rejected.statusCode, rejected.body).toBe(409);
    if (kind === 'sqlite') {
      await pool.close();
      pool = await f.open(git.remote);
      expect(
        pool
          .database!.prepare(
            'SELECT base_sha, reviewed_sha, integrated_sha FROM task_attempt_git WHERE task_id = ?',
          )
          .get(review.taskId),
      ).toEqual({
        base_sha: intent.baseSha,
        reviewed_sha: intent.reviewedSha,
        integrated_sha: null,
      });
    }
    expect((await pool.posting(tokens.other, publication, pending)).json()).toEqual({
      publications: [],
    });
    const shipped = await pool.posting(tokens.other, paths.review!, verdict);
    expect(shipped.statusCode, shipped.body).toBe(200);

    const next = (await f.h.inbox('b', 'worker')).find(({ taskId }) => taskId === f.h.ids.b)!;
    const held = await pool.posting(tokens.other, paths.claim!, f.h.claimInput('b', next, 'held'));
    expect(held.statusCode, held.body).toBe(409);
    expect(held.json()).toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
    if (kind === 'sqlite') {
      await pool.close();
      pool = await f.open(git.remote);
    }
    const registration = await pool.posting(tokens.other, paths.host_register!, {
      ...registerInput('publication-replacement'),
      hostId: 'host-b',
      agentId: 'agent-b',
      roles: ['worker', 'reviewer'],
      workspaceIds: ['workspace-b'],
      bootId: 'replacement-boot',
    });
    expect(registration.statusCode, registration.body).toBe(200);
    const replacement = registration.json<{ sessionId: string; generation: number }>();
    const replacementSession = {
      scopeId,
      sessionId: replacement.sessionId,
      generation: replacement.generation,
    };
    const discovery = await pool.posting(tokens.other, publication, {
      ...replacementSession,
      action: 'pending',
    });
    expect(discovery.statusCode, discovery.body).toBe(200);
    expect(discovery.json()).toMatchObject({
      publications: [
        {
          runId: review.runId,
          taskId: review.taskId,
          baseSha: intent.baseSha,
          reviewedSha: intent.reviewedSha,
          artifacts: expect.arrayContaining([expect.objectContaining({ kind: 'source' })]),
        },
      ],
    });
    const currentTarget = { ...target, ...replacementSession };
    const confirmation = { ...currentTarget, action: 'confirm', integratedSha: intent.reviewedSha };
    const downstream = {
      ...f.h.claimInput('b', next, 'dependent-after-publish'),
      sessionId: replacement.sessionId,
      generation: replacement.generation,
    };
    const noBranch = await pool.posting(tokens.other, publication, confirmation);
    expect(noBranch.json()).toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    expect((await pool.posting(tokens.other, paths.claim!, downstream)).json()).toMatchObject({
      code: 'DEPENDENCY_BLOCKED',
    });
    if (kind === 'sqlite') {
      const conflict = await pool.posting(tokens.other, publication, {
        ...currentTarget,
        action: 'conflict',
        conflictingPaths: ['src/change.ts'],
      });
      expect(conflict.statusCode, conflict.body).toBe(200);
      expect(conflict.json()).toMatchObject({ state: 'conflict', integratedSha: null });
      expect(f.h.store.getSharedRun(tenant, review.runId)?.reconciliation?.decisions).toEqual({
        [`git-publication:${review.taskId}:${review.attempt}`]:
          'Git publication conflict: src/change.ts',
      });
      const stillHeld = await pool.posting(tokens.other, paths.claim!, downstream);
      expect(stillHeld.json()).toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
    }
    const credentialFile = pathJoin(f.h.root, 'publication-token');
    await writeFile(credentialFile, tokens.other, { mode: 0o600 });
    const bridge = createPoolBridge(new URL(pool.origin), credentialFile);
    const client = new Client({ name: 'pool-publication-test', version: '1.0' });
    cleanup.push(
      () => bridge.close(),
      () => client.close(),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await bridge.connect(serverTransport);
    await client.connect(clientTransport);
    const supported = await client.listTools();
    expect(supported.tools.map(({ name }) => name)).toContain(tool);
    git.publish(git.reviewed);
    const confirmed = await client.callTool({ name: tool, arguments: confirmation });
    expect(confirmed.isError, JSON.stringify(confirmed.content)).toBeFalsy();
    const replay = await pool.posting(tokens.other, publication, confirmation);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ state: 'published', integratedSha: intent.reviewedSha });
    git.publish(git.merged);
    const observedLaterTip = await pool.posting(tokens.other, publication, {
      ...confirmation,
      integratedSha: git.merged,
    });
    expect(observedLaterTip.json()).toEqual(replay.json());
    const divergedReplay = await pool.posting(tokens.other, publication, {
      ...confirmation,
      integratedSha: git.sibling,
    });
    expect(divergedReplay.statusCode).toBe(409);
    if (pool.database)
      expect(
        pool.database
          .prepare('SELECT integrated_sha FROM task_attempt_git WHERE task_id = ?')
          .get(review.taskId),
      ).toEqual({ integrated_sha: intent.reviewedSha });
    const accepted = await pool.posting(tokens.other, paths.claim!, downstream);
    expect(accepted.statusCode, accepted.body).toBe(200);
    if (kind === 'sqlite')
      expect(f.h.store.getSharedRun(tenant, review.runId)?.reconciliation?.decisions).toEqual({});
  });
});

it('preserves the remote run tip when real sibling receipts arrive in reverse push order', async () => {
  const f = await poolCoordination('sqlite');
  const git = await publicationRepository(f.h.root, f.h.runId);
  const pool = await f.open(git.remote);
  const database = pool.database!;
  database
    .prepare(
      `INSERT INTO run_git_state
    (tenant_id, crew_run_id, base_branch, base_sha, integration_branch, integration_sha, updated_at)
    VALUES (?, ?, 'main', ?, ?, ?, ?)`,
    )
    .run(tenant, f.h.runId, git.base, git.branch, git.base, f.h.clock.now().toISOString());
  const siblingTaskId = f.h.publishFixtureWork('publication-sibling');
  const dependent = f.h.store.getTask(tenant, f.h.ids.b)!;
  f.h.store.updateTask({ ...dependent, dependsOn: [...dependent.dependsOn, siblingTaskId] });
  const { path: publication } = poolInviteContract.publication;
  const session = { scopeId: 'scope', sessionId: f.h.b.sessionId, generation: f.h.b.generation };
  const targets = [];
  for (const [taskId, reviewedSha] of [
    [f.h.ids.a, git.reviewed],
    [siblingTaskId, git.sibling],
  ] as const) {
    await f.finishWork(`work-${taskId}`, taskId);
    const review = await f.claimReview(taskId);
    const target = {
      ...session,
      runId: f.h.runId,
      taskId,
      attempt: review.attempt,
      sourceDigest: review.sourceDigest,
      reviewedSha,
    };
    const staged = await pool.posting(tokens.other, publication, {
      ...target,
      action: 'intent',
      baseSha: git.base,
      assignmentId: review.assignmentId,
      processInstanceId: review.processInstanceId,
      token: review.token,
    });
    expect(staged.statusCode, staged.body).toBe(200);
    const shipped = await pool.posting(
      tokens.other,
      paths.review!,
      await f.h.reviewInput(review, 'SHIP', `ship-${taskId}`),
    );
    expect(shipped.statusCode, shipped.body).toBe(200);
    targets.push(target);
  }
  git.publish(git.reviewed);
  git.publish(git.merged);
  const [first, second] = targets;
  const confirm = (target: NonNullable<typeof first>, integratedSha: string) =>
    pool.posting(tokens.other, publication, { ...target, action: 'confirm', integratedSha });
  const dependentInvite = (await f.h.inbox('b', 'worker')).find(
    ({ taskId }) => taskId === dependent.id,
  )!;
  const dependentClaim = f.h.claimInput('b', dependentInvite, 'after-siblings');
  const attemptSha = (id: string) =>
    database.prepare('SELECT integrated_sha FROM task_attempt_git WHERE task_id = ?').get(id);
  const runTip = () =>
    database
      .prepare('SELECT integration_sha FROM run_git_state WHERE crew_run_id = ?')
      .get(f.h.runId);
  const later = await confirm(second!, git.merged);
  expect(later.statusCode, later.body).toBe(200);
  for (const mismatched of [git.sibling, 'f'.repeat(40)]) {
    const rejected = await confirm(first!, mismatched);
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(attemptSha(first!.taskId)).toEqual({ integrated_sha: null });
    const held = await pool.posting(tokens.other, paths.claim!, dependentClaim);
    expect(held.json()).toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
  }
  expect(runTip()).toEqual({ integration_sha: git.merged });
  git.publish(git.reviewed, true);
  const rewound = await confirm(first!, git.reviewed);
  expect(rewound.statusCode, rewound.body).toBe(409);
  expect(runTip()).toEqual({ integration_sha: git.merged });
  expect(attemptSha(first!.taskId)).toEqual({ integrated_sha: null });
  git.publish(git.merged);
  const earlier = await confirm(first!, git.reviewed);
  expect(earlier.statusCode, earlier.body).toBe(200);
  expect(attemptSha(first!.taskId)).toEqual({ integrated_sha: git.reviewed });
  expect(attemptSha(second!.taskId)).toEqual({ integrated_sha: git.merged });
  expect(runTip()).toEqual({ integration_sha: git.merged });
  const ready = await pool.posting(tokens.other, paths.claim!, dependentClaim);
  expect(ready.statusCode, ready.body).toBe(200);
});

async function harness(kind: 'memory' | 'sqlite' = 'memory') {
  const database = kind === 'sqlite' ? new Database(':memory:') : undefined;
  const store = database ? new SqliteStore(':memory:', () => database) : new MemoryStore();
  cleanup.push(() => store.close());
  const clock = new FakeClock();
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    userId: 'operator-id',
    tokenHash: hash(tokens.operator),
    scopeIds: ['scope'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    poolId: null,
    maxConcurrent: 3,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const shared: SharedConfiguration = {
    collaborationId: 'pool-test',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [operator],
    async verifyRepository({ installationId, repositoryId, owner, repository }) {
      return { installationId, repositoryId, owner, repository };
    },
  };
  const verifyGitHubIdentity = vi.fn(async (token: string) =>
    token === contributorInput.githubToken
      ? { githubUserId: '12345', githubLogin: 'octocat' }
      : null,
  );
  const options = {
    coordinatorUrl: 'https://coordinator.example',
    binaryBaseUrl: "https://artifacts.example/releases/o'connor/",
    database,
    verifyGitHubIdentity,
    clock,
    store,
    shared,
  };
  const invites = new PoolInvitesService(options);
  const config = loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared);
  const services = buildServices(config, store, clock);
  const app = buildApp(services);
  registerPoolJoinRoutes(app, invites);
  cleanup.push(() => app.close());
  const provision = await app.inject({
    method: 'POST',
    url: '/v1/shared/scopes/put',
    headers: { authorization: `Bearer ${tokens.operator}` },
    payload: scopeInput(),
  });
  expect(provision.statusCode, provision.body).toBe(200);

  function create(payload: Record<string, unknown> = createInput, token = tokens.operator) {
    return app.inject({
      method: 'POST',
      url: '/v1/shared/invites',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload,
    });
  }
  function join(inviteCode: string, patch: Record<string, unknown> = {}) {
    return app.inject({
      method: 'POST',
      url: '/v1/shared/join',
      payload: { ...contributorInput, inviteCode, ...patch },
    });
  }
  let mcpOrigin: string | undefined;
  async function connectPoolMcp(sharedBearer?: string) {
    if (!mcpOrigin) {
      const route = inProcessApp(app);
      cleanup.push(() => route.close());
      mcpOrigin = route.origin;
    }
    let credentialFile: string | undefined;
    if (sharedBearer) {
      const directory = await realpath(await mkdtemp(pathJoin(tmpdir(), 'postbox-pool-mcp-')));
      cleanup.push(() => rm(directory, { recursive: true, force: true }));
      credentialFile = pathJoin(directory, 'credential');
      await writeFile(credentialFile, sharedBearer, { mode: 0o600 });
    }
    const server = createPoolBridge(new URL(mcpOrigin), credentialFile);
    const client = new Client({ name: 'pool-invite-test', version: '1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    cleanup.push(
      () => server.close(),
      () => client.close(),
    );
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  async function registerRunner(joined: PoolJoinResult) {
    return app.inject({
      method: 'POST',
      url: '/v1/shared/hosts/register',
      headers: { authorization: `Bearer ${joined.runnerToken}` },
      payload: {
        ...registerInput(),
        ...envelope('invite-runner-register'),
        roles: joined.config.roles,
        capabilities: joined.config.capabilities,
        workspaceIds: joined.workspaces.map(({ id }) => id),
        maxConcurrent: joined.config.maxSlots,
        provider: joined.config.providers[0],
      },
    });
  }
  return { app, database, clock, shared, options, create, join, connectPoolMcp, registerRunner };
}

describe.each(['memory', 'sqlite'] as const)('%s contributor pool', (kind) => {
  it('rejects an outstanding invite when another repository takes the issued repository name', async () => {
    const h = await harness(kind);
    const issued = (await h.create()).json<PoolInviteCreated>();
    const scope = h.options.store.getSharedScope(issued.invite.tenantId, 'scope')!;
    h.options.store.putSharedScope({ ...scope, repository: 'renamed' });
    h.options.store.putSharedScope({
      ...scope,
      scopeId: 'replacement-scope',
      repositoryId: '21',
      installationId: '11',
    });

    const installer = await h.app.inject({ url: `/join/${issued.inviteCode}` });
    expect(installer.statusCode).toBe(403);
    const redemption = await h.join(issued.inviteCode);
    expect(redemption.statusCode).toBe(403);
    expect(redemption.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(h.options.verifyGitHubIdentity).not.toHaveBeenCalled();
    expect(h.options.store.listSharedGrants(scope.tenantId, 'replacement-scope')).toEqual([]);
  });

  it('redeems scoped invites through HTTP, registers the runner, and rejects concurrent reuse', async () => {
    const h = await harness(kind);
    const created = await h.create();
    expect(created.statusCode, created.body).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const { inviteCode, invite } = created.json<PoolInviteCreated>();
    expect(invite).toMatchObject({ repoScope: 'owner/repo', maxUses: 1, usedCount: 0 });
    expect(invite).not.toHaveProperty('codeHash');
    const twoRedemptions = await Promise.all([h.join(inviteCode), h.join(inviteCode)]);
    expect(twoRedemptions.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
    expect(twoRedemptions.find(({ statusCode }) => statusCode === 409)?.json()).toMatchObject({
      code: 'CONFLICT',
    });
    const result = twoRedemptions.find(({ statusCode }) => statusCode === 201)!;
    expect(result.headers['cache-control']).toBe('no-store');
    const joined = result.json<PoolJoinResult>();
    expect(joined).toMatchObject({
      githubLogin: 'octocat',
      githubUserId: '12345',
      scopeId: 'scope',
      grant: { ownerUserId: 'github:12345', roles: ['worker', 'reviewer'], maxConcurrent: 2 },
      config: { repoScope: 'owner/repo', maxSlots: 2 },
    });
    expect(result.body).not.toContain(contributorInput.githubToken);
    expect(h.options.verifyGitHubIdentity).toHaveBeenCalledWith(
      contributorInput.githubToken,
      expect.objectContaining({ installationId: '10', repositoryId: '20' }),
    );
    const registered = await h.registerRunner(joined);
    expect(registered.statusCode, registered.body).toBe(200);
  });
});

it('creates an invite scoped to QA only', async () => {
  const h = await harness();
  const response = await h.create({ ...createInput, allowedRoles: ['qa'] });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json<PoolInviteCreated>().invite.allowedRoles).toEqual(['qa']);
});

it('stores invitation code hashes and can reload issued credentials from SQLite', async () => {
  const h = await harness('sqlite');
  const { inviteCode, invite } = (await h.create()).json<PoolInviteCreated>();
  const row = h
    .database!.prepare('SELECT * FROM pool_invite WHERE invite_id = ?')
    .get(invite.inviteId);
  expect(row).toMatchObject({ code_hash: hash(inviteCode), used_count: 0 });
  expect(JSON.stringify(row)).not.toContain(inviteCode);
  const joined = (await h.join(inviteCode)).json<PoolJoinResult>();
  h.shared.credentials.splice(1);
  new PoolInvitesService(h.options);
  const registered = await h.registerRunner(joined);
  expect(registered.statusCode, registered.body).toBe(200);
});

it('enforces expiry, revocation and GitHub verification before provisioning', async () => {
  const h = await harness('sqlite');
  const expired = (await h.create()).json<PoolInviteCreated>();
  h.clock.advanceMs(30_000);
  expect(await h.join(expired.inviteCode)).toMatchObject({ statusCode: 403 });
  const revoked = (await h.create()).json<PoolInviteCreated>();
  h.database!.prepare('UPDATE pool_invite SET revoked_at = ? WHERE invite_id = ?').run(
    h.clock.now().toISOString(),
    revoked.invite.inviteId,
  );
  expect(await h.join(revoked.inviteCode)).toMatchObject({ statusCode: 403 });
  expect(h.options.verifyGitHubIdentity).not.toHaveBeenCalled();
  const live = (await h.create({ ...createInput, maxUses: 2 })).json<PoolInviteCreated>();
  expect(await h.join(live.inviteCode, { githubLogin: 'forged' })).toMatchObject({
    statusCode: 400,
  });
  expect(await h.join(live.inviteCode, { githubToken: 'wrong' })).toMatchObject({
    statusCode: 403,
  });
  expect(await h.join(live.inviteCode)).toMatchObject({ statusCode: 201 });
  expect(await h.join(live.inviteCode, { hostId: 'second-host' })).toMatchObject({
    statusCode: 201,
  });
  expect(await h.join(live.inviteCode)).toMatchObject({ statusCode: 409 });
});

it('uses the same invite and join validation and authorization in HTTP and MCP', async () => {
  const h = await harness();
  const client = await h.connectPoolMcp(tokens.operator);
  const catalog = (await client.listTools()).tools.map(({ name }) => name);
  expect(catalog).toEqual([
    poolInviteContract.create.tool,
    poolInviteContract.join.tool,
    poolInviteContract.quotaRelease.tool,
    poolInviteContract.assignmentFailure.tool,
    poolInviteContract.planningAuthority.tool,
    poolInviteContract.gitState.tool,
    poolInviteContract.runCharter.tool,
    poolInviteContract.publication.tool,
    poolInviteContract.artifactUpload.tool,
  ]);
  const result = await client.callTool({
    name: 'postbox_pool_invite_create',
    arguments: createInput,
  });
  expect(result.isError).toBeFalsy();
  expect(result.content).toMatchObject([{ type: 'text' }]);
  const [message] = result.content as Array<{ text: string }>;
  const created = JSON.parse(message!.text) as PoolInviteCreated;
  expect(Value.Check(poolInviteContract.create.outputSchema, created)).toBe(true);
  const joined = await client.callTool({
    name: 'postbox_pool_join',
    arguments: { ...contributorInput, inviteCode: created.inviteCode },
  });
  expect(joined.isError).toBeFalsy();
  const [joinMessage] = joined.content as Array<{ text: string }>;
  const joinView = JSON.parse(joinMessage!.text) as PoolJoinResult;
  expect(Value.Check(poolInviteContract.join.outputSchema, joinView)).toBe(true);
  expect((await h.registerRunner(joinView)).statusCode).toBe(200);
  const unauthorized = await h.connectPoolMcp(joinView.runnerToken);
  expect(await h.create(createInput, '')).toMatchObject({ statusCode: 401 });
  expect(await h.create(createInput, joinView.runnerToken)).toMatchObject({ statusCode: 403 });
  const mcpDenied = await unauthorized.callTool({
    name: 'postbox_pool_invite_create',
    arguments: createInput,
  });
  expect(mcpDenied).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('FORBIDDEN') }],
  });
  const invalid = { ...createInput, allowedRoles: ['dev', 'dev'] };
  expect((await h.create(invalid)).json()).toMatchObject({ code: 'BAD_REQUEST' });
  expect(
    await client.callTool({ name: 'postbox_pool_invite_create', arguments: invalid }),
  ).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('BAD_REQUEST') }],
  });
});

it('serves a shell-safe installer using trusted configuration and blocks invalid invite codes', async () => {
  const h = await harness();
  const created = (await h.create()).json<PoolInviteCreated>();
  expect(created.inviteUrl).toBe(`https://coordinator.example/join/${created.inviteCode}`);
  expect(created.installCommand).toContain(created.inviteUrl);
  const installer = await h.app.inject({
    url: `/join/${created.inviteCode}`,
    headers: { host: 'ignored.example', 'x-forwarded-host': 'ignored.example' },
  });
  expect(installer.statusCode).toBe(200);
  expect(installer.headers['content-type']).toMatch(/^text\/x-shellscript/);
  expect(installer.headers['cache-control']).toBe('no-store');
  expect(installer.body).not.toContain('ignored.example');
  expect(installer.body).toContain("o'\"'\"'connor");
  for (const platform of [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64',
    'linux-arm64',
    'windows-x64',
  ]) {
    expect(installer.body).toContain(platform);
  }
  expect(() => execFileSync('sh', ['-n'], { input: installer.body })).not.toThrow();
  const invalid = await h.app.inject({ url: '/join/%24%28id%29' });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.body).not.toContain('$(id)');
});

it('enrolls through real coordinator and MCP entrypoints and authenticates the runner after restart', async () => {
  const fixture = await githubHarness();
  cleanup.push(() => fixture.close());
  const root = fixture.root;
  const authorities = {
    config: pathJoin(root, 'coordinator.json'),
    replayKey: pathJoin(root, 'replay.key'),
    operatorCredential: pathJoin(root, 'operator.credential'),
    database: pathJoin(root, 'coordinator.sqlite'),
  };
  await writeFile(authorities.replayKey, Buffer.alloc(32, 7), { mode: 0o600 });
  await writeFile(authorities.operatorCredential, tokens.operator, { mode: 0o600 });
  await writeFile(
    authorities.config,
    JSON.stringify({
      collaborationId: fixture.shared.collaborationId,
      keyId: fixture.shared.keyId,
      replayKeyFile: authorities.replayKey,
      credentials: fixture.shared.credentials,
      acceptedDesigns: fixture.acceptedDesigns,
      artifactOrigins: [],
      github: fixture.githubSettings,
    }),
    { mode: 0o600 },
  );

  const identityCalls: string[] = [];
  const identityServer = createServer((request, response) => {
    const path = request.url ?? '';
    identityCalls.push(path);
    const token = request.headers.authorization;
    const allowed = [
      `Bearer ${contributorInput.githubToken}`,
      'Bearer wrong-repository-token',
    ].includes(token ?? '');
    response.setHeader('Content-Type', 'application/json');
    if (!allowed) {
      response.statusCode = 401;
      response.end('{}');
    } else if (path === '/user') {
      response.end('{"id":9007199254741001,"login":"octocat","type":"User"}');
    } else if (path === '/repos/owner/repo') {
      const id = token === 'Bearer wrong-repository-token' ? 21 : 20;
      response.end(JSON.stringify({ id, full_name: 'owner/repo', permissions: { pull: true } }));
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  identityServer.listen(0, '127.0.0.1');
  await once(identityServer, 'listening');
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) => {
        identityServer.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const identityUrl = `http://127.0.0.1:${(identityServer.address() as AddressInfo).port}`;

  async function startCoordinator() {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/pool-coordinator.ts'], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        LOG_LEVEL: 'info',
        TSX_DISABLE_CACHE: '1',
        POSTBOX_LISTENER_PROFILE: 'shared',
        POSTBOX_DB: authorities.database,
        PORT: '0',
        SHARED_CONFIG_FILE: authorities.config,
        POSTBOX_POOL_COORDINATOR_URL: 'https://coordinator.example',
        POSTBOX_POOL_BINARY_BASE_URL: 'https://artifacts.example/releases',
        POSTBOX_POOL_GITHUB_API_URL: identityUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    };
    cleanup.push(stop);
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    let endpoint = '';
    await vi.waitFor(
      () => {
        if (child.exitCode !== null) throw new Error(output);
        endpoint = /"address":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(output)?.[1] ?? '';
        expect(endpoint, output).not.toBe('');
      },
      { timeout: 8000, interval: 20 },
    );
    return { endpoint, stop, logs: () => output };
  }

  async function bridge(endpoint: string, credential = false) {
    const client = new Client({ name: 'onboarding-entrypoint-fixture', version: '1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        'src/cli/pool-mcp.ts',
        '--coordinator',
        endpoint,
        ...(credential ? ['--credential-file', authorities.operatorCredential] : []),
      ],
      cwd: process.cwd(),
      env: { TSX_DISABLE_CACHE: '1' },
      stderr: 'pipe',
    });
    cleanup.push(() => client.close());
    await client.connect(transport);
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      poolInviteContract.create.tool,
      poolInviteContract.join.tool,
      poolInviteContract.quotaRelease.tool,
      poolInviteContract.assignmentFailure.tool,
      poolInviteContract.planningAuthority.tool,
      poolInviteContract.gitState.tool,
      poolInviteContract.runCharter.tool,
      poolInviteContract.publication.tool,
      poolInviteContract.artifactUpload.tool,
    ]);
    return client;
  }
  const headers = (bearer?: string) => ({
    'content-type': 'application/json',
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
  });

  const first = await startCoordinator();
  const provisioned = await fetch(`${first.endpoint}/v1/shared/scopes/put`, {
    method: 'POST',
    headers: headers(tokens.operator),
    body: JSON.stringify(scopeInput()),
  });
  expect(provisioned.status, await provisioned.text()).toBe(200);
  const operator = await bridge(first.endpoint, true);
  const created = await operator.callTool({
    name: poolInviteContract.create.tool,
    arguments: createInput,
  });
  expect(created.isError, JSON.stringify(created)).toBeFalsy();
  const invite = JSON.parse(
    (created.content as Array<{ text: string }>)[0]!.text,
  ) as PoolInviteCreated;
  expect(Value.Check(poolInviteContract.create.outputSchema, invite)).toBe(true);
  expect((await fetch(`${first.endpoint}/join/${invite.inviteCode}`)).status).toBe(200);
  await operator.close();
  await first.stop();

  const second = await startCoordinator();
  const denied = await fetch(`${second.endpoint}/v1/shared/join`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      ...contributorInput,
      inviteCode: invite.inviteCode,
      githubToken: 'wrong-repository-token',
    }),
  });
  expect(denied.status, await denied.text()).toBe(403);
  const contributor = await bridge(second.endpoint);
  const redeemed = await contributor.callTool({
    name: poolInviteContract.join.tool,
    arguments: { ...contributorInput, inviteCode: invite.inviteCode },
  });
  expect(redeemed.isError, JSON.stringify(redeemed)).toBeFalsy();
  const joined = JSON.parse(
    (redeemed.content as Array<{ text: string }>)[0]!.text,
  ) as PoolJoinResult;
  expect(joined).toMatchObject({
    githubUserId: '9007199254741001',
    githubLogin: 'octocat',
    scopeId: 'scope',
  });
  expect(second.logs()).not.toContain(contributorInput.githubToken);
  expect(second.logs()).not.toContain(joined.runnerToken);
  expect(identityCalls).toContain('/user');
  expect(identityCalls).toContain('/repos/owner/repo');
  await contributor.close();
  await second.stop();

  const third = await startCoordinator();
  const registered = await fetch(`${third.endpoint}/v1/shared/hosts/register`, {
    method: 'POST',
    headers: headers(joined.runnerToken),
    body: JSON.stringify({
      ...registerInput(),
      ...envelope('durable-pool-runner'),
      roles: joined.config.roles,
      capabilities: joined.config.capabilities,
      workspaceIds: joined.workspaces.map(({ id }) => id),
      maxConcurrent: joined.config.maxSlots,
      provider: joined.config.providers[0],
    }),
  });
  expect(registered.status, await registered.text()).toBe(200);
  const used = await fetch(`${third.endpoint}/v1/shared/join`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ ...contributorInput, inviteCode: invite.inviteCode }),
  });
  expect(used.status, await used.text()).toBe(409);
}, 35_000);

describe.each(['memory', 'sqlite'] as const)('%s C2a scoped check dispatch transport', (kind) => {
  const c2aSha256 = (s: string) => createHash('sha256').update(s).digest('hex');

  async function createC2aSyntheticFixture() {
    const repo = await realpath(await mkdtemp(pathJoin(tmpdir(), 'postbox-c2a-repo-')));
    const git = (args: string[]) =>
      execFileSync(
        'git',
        [
          '-C',
          repo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
    git(['init', '-b', 'main']);
    await mkdir(pathJoin(repo, 'src'), { recursive: true });
    await writeFile(pathJoin(repo, 'src/base.ts'), 'export const base = 1;\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']);
    git(['checkout', '-B', 'cand-1', baseSha]);
    await writeFile(pathJoin(repo, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
    git(['add', 'src/a.ts']);
    git(['commit', '-m', 'cand-1']);
    const commitSha1 = git(['rev-parse', 'HEAD']);
    const treeSha1 = await resolveCommittedTreeSha(repo, commitSha1);
    const sourceDigest1 = await computeCommittedSourceDigest(repo, '20', baseSha, commitSha1);
    return {
      repo,
      baseSha,
      commitSha1,
      treeSha1,
      sourceDigest1,
      cleanup: () => rm(repo, { recursive: true, force: true }),
    };
  }
  async function openC2aDispatchHarness(storeKind: 'memory' | 'sqlite') {
    const fx = await createC2aSyntheticFixture();
    const savedRepoPaths = process.env.POSTBOX_SHARED_REPO_PATHS;
    process.env.POSTBOX_SHARED_REPO_PATHS = `owner/repo=${fx.repo}`;
    const dir = await mkdtemp(pathJoin(tmpdir(), 'postbox-c2a-'));
    const dbPath = pathJoin(dir, 'state.sqlite');
    const store = storeKind === 'memory' ? new MemoryStore() : new SqliteStore(dbPath);
    const clock = new FakeClock();
    const tenantId = 'shared:c2a-dispatch';
    const keyPairA = generateKeyPairSync('ed25519');
    const keyPairB = generateKeyPairSync('ed25519');
    const pubA = keyPairA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pubB = keyPairB.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const inputs = { mode: 'synthetic' };
    const baseManifest = {
      checkId: 'synthetic.check',
      profileVersion: '1.0.0',
      inputs,
      inputsDigest: computeInputsDigest(inputs),
      requiredCapabilities: ['typescript'],
      resourceBounds: {
        timeoutMs: 30_000,
        memoryMb: 512,
        cpus: 1,
        pidsLimit: 64,
        maxOutputBytes: 65_536,
      },
      isolation: {
        network: 'none' as const,
        readOnlyInput: true as const,
        scratchMode: 'disposable_outside_checkout' as const,
        noGitMetadata: true as const,
        noHostCredentials: true as const,
        sandboxBoundary: 'sandbox-boundary-1',
      },
      expectedEvidence: [{ kind: 'synthetic_output', requiredDigests: ['log'] }],
      probeRef: 'synthetic-probe:v1',
      executorRef: 'synthetic-executor:v1',
    };
    const manifest: ApprovedProfileManifest = {
      ...baseManifest,
      profileDigest: computeProfileDigest(baseManifest),
    };
    const policyConfig = {
      policyVersion: '1.0',
      checks: {
        'synthetic.check': {
          profileVersion: manifest.profileVersion,
          profileDigest: manifest.profileDigest,
          inputsDigest: manifest.inputsDigest,
        },
      },
      rules: [
        {
          id: 'base-work',
          match: { labels: ['synthetic'], roles: ['dev' as const] },
          requireChecks: ['synthetic.check'],
        },
      ],
    };
    const policy = deriveEffectiveVerificationPolicy(policyConfig, { issueLabels: ['synthetic'] });

    const operatorTok = 'c2a-op-tok';
    const runnerATok = 'c2a-runner-a';
    const runnerBTok = 'c2a-runner-b';
    const legacyTok = 'c2a-legacy';
    const wrongScopeTok = 'c2a-wrong-scope';
    const wrongStageTok = 'c2a-wrong-stage';
    const expiredTok = 'c2a-expired';
    const baseRepo = { installationId: '10', repositoryId: '20' };
    const grantFull = {
      enabled: true,
      stages: ['work', 'review', 'qa'] as const,
      checkIds: ['synthetic.check'],
      profileDigests: [manifest.profileDigest],
      allowBundleRead: true,
      allowBundleUpload: true,
    };
    const credentials: SharedCredential[] = [
      {
        id: 'cred-op',
        audience: 'shared-v1',
        tokenHash: c2aSha256(operatorTok),
        userId: 'user-op',
        poolId: 'pool-op',
        scopeIds: ['scope'],
        permissions: ['operator'],
        repositories: [baseRepo],
        roles: ['planner'],
        capabilities: ['typescript'],
        workspaces: [],
        maxConcurrent: 4,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        id: 'cred-a',
        audience: 'shared-v1',
        tokenHash: c2aSha256(runnerATok),
        userId: 'user-a',
        poolId: 'pool-a',
        scopeIds: ['scope'],
        permissions: ['contribute', 'plan'],
        repositories: [baseRepo],
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: { ...grantFull, stages: [...grantFull.stages] },
      },
      {
        id: 'cred-b',
        audience: 'shared-v1',
        tokenHash: c2aSha256(runnerBTok),
        userId: 'user-b',
        poolId: 'pool-b',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [baseRepo],
        roles: ['worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-b', repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: { ...grantFull, stages: [...grantFull.stages] },
      },
      {
        id: 'cred-legacy',
        audience: 'shared-v1',
        tokenHash: c2aSha256(legacyTok),
        userId: 'user-l',
        poolId: 'pool-l',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [baseRepo],
        roles: ['worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-l', repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: { ...grantFull, stages: [...grantFull.stages] },
      },
      {
        id: 'cred-wrong-scope',
        audience: 'shared-v1',
        tokenHash: c2aSha256(wrongScopeTok),
        userId: 'user-ws',
        poolId: 'pool-ws',
        scopeIds: ['other-scope'],
        permissions: ['contribute'],
        repositories: [baseRepo],
        roles: ['worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-ws', repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: { ...grantFull, stages: [...grantFull.stages] },
      },
      {
        id: 'cred-wrong-stage',
        audience: 'shared-v1',
        tokenHash: c2aSha256(wrongStageTok),
        userId: 'user-wst',
        poolId: 'pool-wst',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [baseRepo],
        roles: ['qa'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-wst', repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: { ...grantFull, stages: ['qa'] },
      },
      {
        id: 'cred-expired',
        audience: 'shared-v1',
        tokenHash: c2aSha256(expiredTok),
        userId: 'user-ex',
        poolId: 'pool-a',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [baseRepo],
        roles: ['worker'],
        capabilities: ['typescript'],
        workspaces: [{ id: 'ws-a', repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        expiresAt: '2000-01-01T00:00:00.000Z',
        revokedAt: null,
        verificationGrant: { ...grantFull, stages: [...grantFull.stages] },
      },
    ];
    const sharedConfig: SharedConfiguration = {
      collaborationId: 'c2a-dispatch',
      keyId: 'c2a-replay-key',
      artifactOrigins: ['https://example.invalid'],
      replayKey: Buffer.alloc(32, 9),
      async verifyRepository(identity) {
        return identity;
      },
      credentials,
      approvedProfileManifests: [manifest],
      verifierKeys: [
        {
          keyId: 'vk-a',
          publicKey: pubA,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-a',
          hostId: 'host-a',
          allowedProfileDigests: [manifest.profileDigest],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          keyId: 'vk-b',
          publicKey: pubB,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-b',
          hostId: 'host-b',
          allowedProfileDigests: [manifest.profileDigest],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          keyId: 'vk-l',
          publicKey: pubA,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-l',
          hostId: 'host-l',
          allowedProfileDigests: [manifest.profileDigest],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
        {
          keyId: 'vk-wst',
          publicKey: pubA,
          tenantId,
          scopeId: 'scope',
          poolId: 'pool-wst',
          hostId: 'host-wst',
          allowedProfileDigests: [manifest.profileDigest],
          allowedSandboxBoundaryIds: ['sandbox-boundary-1'],
          expiresAt: '2099-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
    };
    const services = buildServices(
      {
        ...loadConfig({ AUTH_MODE: 'local' }),
        listenerProfile: 'shared' as const,
        shared: sharedConfig,
      },
      store,
      clock,
    );
    const app = buildApp(services);
    registerPoolJoinRoutes(
      app,
      new PoolInvitesService({
        coordinatorUrl: 'http://127.0.0.1',
        binaryBaseUrl: 'https://artifacts.example/releases',
        verifyGitHubIdentity: async () => null,
        shared: sharedConfig,
        clock,
        store,
      }),
    );
    await app.ready();
    const post = async (url: string, bearer: string, body: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${bearer}` },
        payload: body,
      });
      return { status: res.statusCode, body: res.json() as Record<string, unknown> };
    };

    const scopePut = await post('/v1/shared/scopes/put', operatorTok, {
      ...scopeInput('c2a-scope'),
      allowedPoolIds: ['pool-a', 'pool-b', 'pool-l', 'pool-wst'],
      plannerPoolIds: ['pool-a'],
      requiredChecks: ['synthetic.check'],
      qaStage: 'required',
      verificationPolicy: policyConfig,
    });
    expect(scopePut.status, JSON.stringify(scopePut.body)).toBe(200);

    const makeOffer = (nowMs: number, overrides: Record<string, unknown> = {}) => ({
      scopeId: 'scope',
      checkId: manifest.checkId,
      profileVersion: manifest.profileVersion,
      profileDigest: manifest.profileDigest,
      inputsDigest: manifest.inputsDigest,
      requiredCapabilities: ['typescript'],
      probeDigest: c2aSha256('probe-c2a'),
      probedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 120_000).toISOString(),
      ...overrides,
    });

    const registerRunner = async (
      tok: string,
      opts: {
        reqId: string;
        poolId: string;
        hostId: string;
        agentId: string;
        wsId: string;
        roles: string[];
        upgraded: boolean;
        readiness?: Array<Record<string, unknown>>;
        grantStages?: string[];
      },
    ) => {
      const gp = await post('/v1/shared/grants/put', tok, {
        ...envelope(opts.reqId + '-g'),
        scopeId: 'scope',
        poolId: opts.poolId,
        expectedRevision: 0,
        roles: opts.roles,
        capabilities: ['typescript'],
        workspaces: [{ id: opts.wsId, repositoryId: '20', isolation: 'isolated' }],
        maxConcurrent: 2,
        enabled: true,
        verificationGrant: {
          ...grantFull,
          stages: opts.grantStages ?? [...grantFull.stages],
        },
      });
      expect(gp.status, JSON.stringify(gp.body)).toBe(200);
      const reg = await post('/v1/shared/hosts/register', tok, {
        ...envelope(opts.reqId + '-r'),
        scopeId: 'scope',
        hostId: opts.hostId,
        agentId: opts.agentId,
        bootId: 'boot-' + opts.hostId,
        roles: opts.roles,
        capabilities: ['typescript'],
        workspaceIds: [opts.wsId],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        ...(opts.upgraded ? { protocolCapabilities: ['verification-jobs-v1'] } : {}),
        ...(opts.readiness !== undefined ? { readiness: opts.readiness } : {}),
      });
      expect(reg.status, JSON.stringify(reg.body)).toBe(200);
      return reg.body as { sessionId: string; generation: number };
    };

    const seedPendingJob = async () => {
      const nowIso = clock.now().toISOString();
      store.insertCrewRun({
        id: 'run-c2a',
        tenantId,
        brief: 'C2a dispatch run',
        workingContext: { repoPath: fx.repo, isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
        state: 'executing',
        summary: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      store.upsertRunGitState({
        crewRunId: 'run-c2a',
        tenantId,
        baseBranch: 'main',
        baseSha: fx.baseSha,
        integrationBranch: 'postbox/run-c2a',
        integrationSha: fx.baseSha,
        updatedAt: nowIso,
      });
      store.insertTask({
        id: 'task-1',
        tenantId,
        crewRunId: 'run-c2a',
        description: 'Synthetic task',
        dependsOn: [],
        state: 'claimed',
        attempt: 0,
        claimedBy: 'member-producer',
        workerEnvironmentId: null,
        reviewFindings: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      store.putSharedSession({
        tenantId,
        scopeId: 'scope',
        sessionId: 'session-producer',
        generation: 1,
        credentialId: 'cred-producer',
        userId: 'user-producer',
        poolId: 'pool-producer',
        hostId: 'host-producer',
        agentId: 'agent-producer',
        bootId: 'boot-producer',
        roles: ['worker'],
        capabilities: ['typescript'],
        workspaceIds: ['ws-prod'],
        maxConcurrent: 2,
        runnerType: 'cli',
        provider: 'fake',
        actorId: 'actor-producer',
        activity: 'working',
        status: 'active',
        expiresAt: new Date(clock.now().getTime() + 600_000).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      store.putSharedRun({
        tenantId,
        runId: 'run-c2a',
        scopeId: 'scope',
        repositoryId: '20',
        issueNumber: 77,
        issueUrl: 'https://github.com/owner/repo/issues/77',
        baseSha: fx.baseSha,
        planningState: 'planned',
        deliveryState: 'working',
        qaState: 'not_started',
        qaAttempt: 0,
        reviewedIntegrationSha: null,
        taskLabels: {
          'task-1': {
            roles: ['dev'],
            capabilities: ['typescript'],
            reviewCapabilities: ['typescript'],
            plannedPaths: ['src/a.ts'],
          },
        },
        memberIdentities: [],
        effectiveVerificationPolicy: policy,
        coordination: {
          coordinatorActorId: 'actor-coord',
          invitations: [],
          assignments: [
            {
              assignmentId: 'assign-work-0',
              kind: 'work',
              runId: 'run-c2a',
              scopeId: 'scope',
              taskId: 'task-1',
              attempt: 0,
              credentialId: 'cred-producer',
              userId: 'user-producer',
              poolId: 'pool-producer',
              hostId: 'host-producer',
              agentId: 'agent-producer',
              sessionId: 'session-producer',
              generation: 1,
              memberId: 'member-producer',
              workspaceId: 'ws-prod',
              tokenHash: c2aSha256('P'.repeat(43)),
              processInstanceId: 'proc-prod',
              leaseRevision: 0,
              renewSequence: 0,
              progressSequence: 0,
              progressDigest: null,
              leaseExpiresAt: new Date(clock.now().getTime() + 600_000).toISOString(),
              renewBy: new Date(clock.now().getTime() + 300_000).toISOString(),
              noProgressDeadlineAt: new Date(clock.now().getTime() + 600_000).toISOString(),
              continuousDeadlineAt: new Date(clock.now().getTime() + 900_000).toISOString(),
              state: 'active',
              requiredChecks: ['synthetic.check'],
              sourceDigest: fx.sourceDigest1,
              createdAt: nowIso,
              updatedAt: nowIso,
              invitationMessageId: 'inv-work-0',
            },
          ],
          outcomes: [],
          reviewBindings: [],
          quarantines: [],
          recoveries: [],
          invitationGeneration: 1,
          verificationBundles: [],
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never);
      const target = {
        kind: 'candidate' as const,
        scopeId: 'scope',
        runId: 'run-c2a',
        taskId: 'task-1',
        workAttempt: 0,
        originalProducerMemberId: 'member-producer',
        originalProducerUserId: 'user-producer',
        baseSha: fx.baseSha,
        commitSha: fx.commitSha1,
        treeSha: fx.treeSha1,
        sourceDigest: fx.sourceDigest1,
      };
      const reqPin = c2aSha256(
        canonicalCrewPayload([
          {
            checkId: manifest.checkId,
            stage: 'work',
            profileVersion: manifest.profileVersion,
            profileDigest: manifest.profileDigest,
          },
        ]),
      );
      const created = await services.shared!.ensurePendingVerificationJob({
        scopeId: 'scope',
        runId: 'run-c2a',
        stage: 'work',
        target,
        checkId: manifest.checkId,
        profileVersion: manifest.profileVersion,
        profileDigest: manifest.profileDigest,
        policyDigest: policy.policyDigest,
        inputsDigest: manifest.inputsDigest,
        requiredChecksDigest: reqPin,
        transferKey: 'bundle-c2a-1',
      });
      return created.job;
    };

    const close = async () => {
      await app.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
      await fx.cleanup();
      if (savedRepoPaths === undefined) delete process.env.POSTBOX_SHARED_REPO_PATHS;
      else process.env.POSTBOX_SHARED_REPO_PATHS = savedRepoPaths;
    };

    return {
      services,
      store,
      clock,
      post,
      makeOffer,
      registerRunner,
      seedPendingJob,
      close,
      runnerATok,
      runnerBTok,
      legacyTok,
      wrongScopeTok,
      wrongStageTok,
      expiredTok,
      manifest,
    };
  }

  it('dispatches once to upgraded ready runner, denies second concurrent claim, and rejects legacy/unready/wrong-scope/wrong-stage/expired/check-only escalation', async () => {
    const ctx = await openC2aDispatchHarness(kind);
    try {
      const t0 = ctx.clock.now().getTime();
      const job = await ctx.seedPendingJob();

      const sessA = await ctx.registerRunner(ctx.runnerATok, {
        reqId: 'c2a-a',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        wsId: 'ws-a',
        roles: ['worker'],
        upgraded: true,
        readiness: [ctx.makeOffer(t0)],
      });
      const sessB = await ctx.registerRunner(ctx.runnerBTok, {
        reqId: 'c2a-b',
        poolId: 'pool-b',
        hostId: 'host-b',
        agentId: 'agent-b',
        wsId: 'ws-b',
        roles: ['worker'],
        upgraded: true,
        readiness: [ctx.makeOffer(t0)],
      });
      const sessLegacy = await ctx.registerRunner(ctx.legacyTok, {
        reqId: 'c2a-l',
        poolId: 'pool-l',
        hostId: 'host-l',
        agentId: 'agent-l',
        wsId: 'ws-l',
        roles: ['worker'],
        upgraded: false,
        readiness: [ctx.makeOffer(t0)],
      });
      const sessWrongStage = await ctx.registerRunner(ctx.wrongStageTok, {
        reqId: 'c2a-wst',
        poolId: 'pool-wst',
        hostId: 'host-wst',
        agentId: 'agent-wst',
        wsId: 'ws-wst',
        roles: ['qa'],
        upgraded: true,
        grantStages: ['qa'],
        readiness: [ctx.makeOffer(t0)],
      });

      // Legacy runner (no protocol opt-in) fails closed on inbox & claim.
      const legacyInbox = await ctx.post('/v1/shared/verification/inbox', ctx.legacyTok, {
        ...envelope('l-inbox'),
        scopeId: 'scope',
        sessionId: sessLegacy.sessionId,
        sessionGeneration: sessLegacy.generation,
      });
      expect(legacyInbox.status).toBe(403);
      const legacyClaim = await ctx.post('/v1/shared/verification/claim', ctx.legacyTok, {
        ...envelope('l-claim'),
        runId: 'run-c2a',
        scopeId: 'scope',
        sessionId: sessLegacy.sessionId,
        sessionGeneration: sessLegacy.generation,
        processInstanceId: 'proc-l',
        jobId: job.jobId,
        expectedEligibilityGeneration: job.eligibilityGeneration,
      });
      expect(legacyClaim.status).toBe(403);

      // Cross-scope and expired credentials fail closed.
      const wrongScopeInbox = await ctx.post('/v1/shared/verification/inbox', ctx.wrongScopeTok, {
        ...envelope('ws-inbox'),
        scopeId: 'scope',
        sessionId: sessA.sessionId,
        sessionGeneration: sessA.generation,
      });
      expect([401, 403]).toContain(wrongScopeInbox.status);
      const expiredInbox = await ctx.post('/v1/shared/verification/inbox', ctx.expiredTok, {
        ...envelope('ex-inbox'),
        scopeId: 'scope',
        sessionId: sessA.sessionId,
        sessionGeneration: sessA.generation,
      });
      expect([401, 403]).toContain(expiredInbox.status);

      // Wrong role/stage (qa-only grant) never sees and cannot claim work check.
      const wrongStageInbox = await ctx.post('/v1/shared/verification/inbox', ctx.wrongStageTok, {
        ...envelope('wst-inbox'),
        scopeId: 'scope',
        sessionId: sessWrongStage.sessionId,
        sessionGeneration: sessWrongStage.generation,
      });
      expect(wrongStageInbox.status).toBe(200);
      expect(wrongStageInbox.body.items).toEqual([]);
      const wrongStageClaim = await ctx.post('/v1/shared/verification/claim', ctx.wrongStageTok, {
        ...envelope('wst-claim'),
        runId: 'run-c2a',
        scopeId: 'scope',
        sessionId: sessWrongStage.sessionId,
        sessionGeneration: sessWrongStage.generation,
        processInstanceId: 'proc-wst',
        jobId: job.jobId,
        expectedEligibilityGeneration: job.eligibilityGeneration,
      });
      expect(wrongStageClaim.status).toBe(403);

      // Eligible upgraded runner A sees the job and claims concurrently against eligible runner B — exactly one wins.
      const inboxA = await ctx.post('/v1/shared/verification/inbox', ctx.runnerATok, {
        ...envelope('a-inbox'),
        scopeId: 'scope',
        sessionId: sessA.sessionId,
        sessionGeneration: sessA.generation,
      });
      expect(inboxA.status).toBe(200);
      expect((inboxA.body.items as Array<{ jobId: string }>).map((i) => i.jobId)).toEqual([
        job.jobId,
      ]);

      const [claimA, claimB] = await Promise.all([
        ctx.post('/v1/shared/verification/claim', ctx.runnerATok, {
          ...envelope('a-claim'),
          runId: 'run-c2a',
          scopeId: 'scope',
          sessionId: sessA.sessionId,
          sessionGeneration: sessA.generation,
          processInstanceId: 'proc-a',
          jobId: job.jobId,
          expectedEligibilityGeneration: job.eligibilityGeneration,
        }),
        ctx.post('/v1/shared/verification/claim', ctx.runnerBTok, {
          ...envelope('b-claim'),
          runId: 'run-c2a',
          scopeId: 'scope',
          sessionId: sessB.sessionId,
          sessionGeneration: sessB.generation,
          processInstanceId: 'proc-b',
          jobId: job.jobId,
          expectedEligibilityGeneration: job.eligibilityGeneration,
        }),
      ]);
      const statuses = [claimA.status, claimB.status].sort((x, y) => x - y);
      expect(statuses).toEqual([200, 409]);
      const winner =
        claimA.status === 200
          ? { body: claimA.body, tok: ctx.runnerATok, sess: sessA, proc: 'proc-a' }
          : { body: claimB.body, tok: ctx.runnerBTok, sess: sessB, proc: 'proc-b' };

      // Check-only lease authority: schema-valid ordinary outcome/review/qa_submit/git-state/publication calls hit real authority rejections (never 400).
      const leaseToken = winner.body.token as string;
      const leaseId = winner.body.leaseId as string;
      const badOutcome = await ctx.post('/v1/shared/outcomes', winner.tok, {
        ...envelope('bad-out'),
        runId: 'run-c2a',
        sessionId: winner.sess.sessionId,
        generation: winner.sess.generation,
        processInstanceId: winner.proc,
        taskId: 'task-1',
        assignmentId: leaseId,
        attempt: 0,
        token: leaseToken,
        outcome: 'completed',
        sourceDigest: c2aSha256('src'),
        evidenceDigest: c2aSha256('ev'),
        checks: [{ name: 'synthetic.check', status: 'pass', evidenceDigest: c2aSha256('chk') }],
        artifacts: [
          {
            uri: 'https://example.invalid/ev',
            digest: c2aSha256('art'),
            shareWithTaskIds: [],
            kind: 'evidence',
          },
        ],
      });
      expect([403, 409], JSON.stringify(badOutcome.body)).toContain(badOutcome.status);
      const badReview = await ctx.post('/v1/shared/reviews', winner.tok, {
        ...envelope('bad-rev'),
        runId: 'run-c2a',
        sessionId: winner.sess.sessionId,
        generation: winner.sess.generation,
        processInstanceId: winner.proc,
        taskId: 'task-1',
        assignmentId: leaseId,
        attempt: 0,
        token: leaseToken,
        sourceDigest: c2aSha256('src'),
        evidenceDigest: c2aSha256('ev'),
        decision: 'SHIP',
        feedback: 'no',
      });
      expect([403, 409], JSON.stringify(badReview.body)).toContain(badReview.status);
      const badQa = await ctx.post('/v1/shared/qa/verdicts', winner.tok, {
        ...envelope('bad-qa'),
        runId: 'run-c2a',
        sessionId: winner.sess.sessionId,
        generation: winner.sess.generation,
        processInstanceId: winner.proc,
        assignmentId: leaseId,
        token: leaseToken,
        attempt: 0,
        reviewedIntegrationSha: 'a'.repeat(40),
        headSha: 'a'.repeat(40),
        observedTreeSha: 'b'.repeat(40),
        worktreeDirty: false,
        verdict: 'QA_PASS',
        criteriaChecks: [],
        commandEvidence: [],
        findings: [],
      });
      expect([403, 409], JSON.stringify(badQa.body)).toContain(badQa.status);
      const badGitState = await ctx.post('/v1/shared/git-state', winner.tok, {
        ...envelope('bad-gs'),
        scopeId: 'scope',
        runId: 'run-c2a',
        sessionId: winner.sess.sessionId,
        generation: winner.sess.generation,
        assignmentId: leaseId,
        processInstanceId: winner.proc,
        token: leaseToken,
        action: 'record_attempt',
        taskId: 'task-1',
        attempt: 0,
        baseSha: 'a'.repeat(40),
        sourceDigest: c2aSha256('src'),
        reviewedSha: 'b'.repeat(40),
      });
      expect([403, 409], JSON.stringify(badGitState.body)).toContain(badGitState.status);
      const badPub = await ctx.post('/v1/shared/pool-publication', winner.tok, {
        ...envelope('bad-pub'),
        scopeId: 'scope',
        runId: 'run-c2a',
        sessionId: winner.sess.sessionId,
        generation: winner.sess.generation,
        assignmentId: leaseId,
        processInstanceId: winner.proc,
        token: leaseToken,
        action: 'intent',
        taskId: 'task-1',
        attempt: 0,
        baseSha: 'a'.repeat(40),
        sourceDigest: c2aSha256('src'),
        reviewedSha: 'b'.repeat(40),
      });
      expect([403, 409], JSON.stringify(badPub.body)).toContain(badPub.status);
      const runAfterNeg = ctx.store.getSharedRun('shared:c2a-dispatch', 'run-c2a')!;
      expect(runAfterNeg.coordination!.outcomes).toHaveLength(0);
      expect(runAfterNeg.coordination!.reviewBindings).toHaveLength(0);
      expect(runAfterNeg.qaReports ?? []).toHaveLength(0);
    } finally {
      await ctx.close();
    }
  });

  it('keeps verification authority strictly in verificationGrant.stages (isolated from ordinary roles) and grants zero ordinary verdict/publication rights', async () => {
    const ctx = await openC2aDispatchHarness(kind);
    try {
      const t0 = ctx.clock.now().getTime();
      const job = await ctx.seedPendingJob();

      // Worker role WITH qa-only verificationGrant -> hidden and 403 on work check.
      const sessWorkerQaGrant = await ctx.registerRunner(ctx.runnerBTok, {
        reqId: 'c2a-iso-wqa',
        poolId: 'pool-b',
        hostId: 'host-b',
        agentId: 'agent-b',
        wsId: 'ws-b',
        roles: ['worker'],
        upgraded: true,
        grantStages: ['qa'],
        readiness: [ctx.makeOffer(t0)],
      });
      const wqaInbox = await ctx.post('/v1/shared/verification/inbox', ctx.runnerBTok, {
        ...envelope('wqa-in'),
        scopeId: 'scope',
        sessionId: sessWorkerQaGrant.sessionId,
        sessionGeneration: sessWorkerQaGrant.generation,
      });
      expect(wqaInbox.status).toBe(200);
      expect(wqaInbox.body.items).toEqual([]);
      const wqaClaim = await ctx.post('/v1/shared/verification/claim', ctx.runnerBTok, {
        ...envelope('wqa-cl'),
        runId: 'run-c2a',
        scopeId: 'scope',
        sessionId: sessWorkerQaGrant.sessionId,
        sessionGeneration: sessWorkerQaGrant.generation,
        processInstanceId: 'proc-wqa',
        jobId: job.jobId,
        expectedEligibilityGeneration: job.eligibilityGeneration,
      });
      expect(wqaClaim.status).toBe(403);

      // Planner-only role WITH explicit work verificationGrant -> can see/claim work check, zero ordinary outcome/publication rights.
      const sessPlannerWorkGrant = await ctx.registerRunner(ctx.runnerATok, {
        reqId: 'c2a-iso-pw',
        poolId: 'pool-a',
        hostId: 'host-a',
        agentId: 'agent-a',
        wsId: 'ws-a',
        roles: ['planner'],
        upgraded: true,
        grantStages: ['work'],
        readiness: [ctx.makeOffer(t0)],
      });
      const pwInbox = await ctx.post('/v1/shared/verification/inbox', ctx.runnerATok, {
        ...envelope('pw-in'),
        scopeId: 'scope',
        sessionId: sessPlannerWorkGrant.sessionId,
        sessionGeneration: sessPlannerWorkGrant.generation,
      });
      expect(pwInbox.status).toBe(200);
      expect((pwInbox.body.items as Array<{ jobId: string }>).map((i) => i.jobId)).toEqual([
        job.jobId,
      ]);
      const pwClaim = await ctx.post('/v1/shared/verification/claim', ctx.runnerATok, {
        ...envelope('pw-cl'),
        runId: 'run-c2a',
        scopeId: 'scope',
        sessionId: sessPlannerWorkGrant.sessionId,
        sessionGeneration: sessPlannerWorkGrant.generation,
        processInstanceId: 'proc-pw',
        jobId: job.jobId,
        expectedEligibilityGeneration: job.eligibilityGeneration,
      });
      expect(pwClaim.status, JSON.stringify(pwClaim.body)).toBe(200);
      const pwOutcome = await ctx.post('/v1/shared/outcomes', ctx.runnerATok, {
        ...envelope('pw-out'),
        runId: 'run-c2a',
        sessionId: sessPlannerWorkGrant.sessionId,
        generation: sessPlannerWorkGrant.generation,
        processInstanceId: 'proc-pw',
        taskId: 'task-1',
        assignmentId: pwClaim.body.leaseId,
        attempt: 0,
        token: pwClaim.body.token,
        outcome: 'completed',
        sourceDigest: c2aSha256('src'),
        evidenceDigest: c2aSha256('ev'),
        checks: [{ name: 'synthetic.check', status: 'pass', evidenceDigest: c2aSha256('chk') }],
        artifacts: [
          {
            uri: 'https://example.invalid/ev',
            digest: c2aSha256('art'),
            shareWithTaskIds: [],
            kind: 'evidence',
          },
        ],
      });
      expect([403, 409], JSON.stringify(pwOutcome.body)).toContain(pwOutcome.status);
    } finally {
      await ctx.close();
    }
  });
});
