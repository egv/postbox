import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { type PoolInviteCreated, type PoolJoinResult } from '../../src/contracts/runner-pool';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import { DEFAULT_TENANT, type Caller } from '../../src/domain/types';
import { buildApp } from '../../src/http/app';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { buildServices } from '../../src/services/container';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { BbCliProjectResolver, FakeProjectResolver } from '../../src/services/project-resolver';
import { BbCliSpawner, FakeSpawner, safeHost } from '../../src/services/spawner';
import { BbCliThreadResolver, FakeThreadResolver } from '../../src/services/thread-resolver';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeWaker } from '../helpers';
import { envelope, registerInput, tokens } from '../helpers/shared-026';
import {
  coordinationHarness,
  type Assignment,
  type Invitation,
} from '../helpers/shared-026.coordination';

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function caller(actorId: string): Caller {
  return { tenantId: DEFAULT_TENANT, actorId };
}

const LINUX_HOST_ID = 'host_bqjiirzvck';
const LINUX_HOST_NAME = 'hetzner-3092619';
const MAC_HOST_ID = 'host_ajja5ehcxs';
const MAC_HOST_NAME = 'Gennady\u2019s MacBook Pro';

describe.each(['memory', 'sqlite'] as const)(
  'multi-host BB-native crews (%s store, 046)',
  (storeKind) => {
    async function setupMultiHostNative() {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-multihost-046-')));
      cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const linuxRepo = join(root, 'linux-repo');
      mkdirSync(join(linuxRepo, '.postbox'), { recursive: true });
      writeFileSync(
        join(linuxRepo, '.postbox', 'crew.yaml'),
        JSON.stringify(
          {
            roles: {
              'macos-builder': {
                label: 'macOS Builder',
                kind: 'worker',
                description: 'Builds Xcode / Swift targets on macOS',
                prompt: 'Build and test on macOS.',
                host: MAC_HOST_NAME,
              },
            },
          },
          null,
          2,
        ),
      );

      const dbPath = join(root, 'postbox.db');
      const store = storeKind === 'sqlite' ? new SqliteStore(dbPath) : new MemoryStore();
      cleanup.push(() => store.close());

      const clock = new FakeClock();
      const spawner = new FakeSpawner({ assignEnvironmentIds: true });
      const waker = new FakeWaker();
      const projectResolver = new FakeProjectResolver(
        { [linuxRepo]: 'proj_multi' },
        {
          proj_multi: [
            {
              hostId: LINUX_HOST_ID,
              hostName: LINUX_HOST_NAME,
              repoPath: linuxRepo,
              isDefault: true,
            },
            {
              hostId: MAC_HOST_ID,
              hostName: MAC_HOST_NAME,
              repoPath: '/Users/egv/dev/tone',
              isDefault: false,
            },
          ],
        },
      );
      const threadResolver = new FakeThreadResolver(
        { thr_origin_linux: linuxRepo },
        [],
        false,
        { thr_origin_linux: 'proj_multi' },
        { thr_origin_linux: LINUX_HOST_ID },
      );

      const config = loadConfig({ AUTH_MODE: 'local' });
      const services = buildServices(
        config,
        store,
        clock,
        spawner,
        waker,
        threadResolver,
        projectResolver,
      );
      const app = buildApp(services);
      await app.ready();
      cleanup.push(() => app.close());

      return { app, services, store, spawner, waker, linuxRepo };
    }

    it('routes role-host and task-host workers, rejects unknown hosts, pairs reviewers to worker host+worktree, and keeps rework sticky', async () => {
      const { app, services, store, spawner } = await setupMultiHostNative();

      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/crew/runs/from-thread',
        headers: { 'x-postbox-actor': 'operator' },
        payload: {
          threadId: 'thr_origin_linux',
          brief: 'Ship cross-platform Linux + macOS build',
          workers: 4,
          isolation: 'worktree',
        },
      });
      expect(startRes.statusCode, startRes.body).toBe(201);
      const runId = (startRes.json() as { id: string }).id;

      // Flush async launches
      await new Promise((r) => setTimeout(r, 30));

      // Planner spawn prompt includes registered BB project hosts in roleRoster
      const plannerReq = spawner.requests.find((r) => r.role === 'planner')!;
      expect(plannerReq).toBeDefined();
      expect(plannerReq.host).toBe(LINUX_HOST_ID);
      expect(plannerReq.roleRoster).toContain(LINUX_HOST_NAME);
      expect(plannerReq.roleRoster).toContain(MAC_HOST_NAME);
      expect(plannerReq.roleRoster).toContain('macos-builder');

      const planner = store.listCrewMembers(runId).find((m) => m.role === 'planner')!;
      expect(planner.host).toBe(LINUX_HOST_ID);

      // 1. Reject unregistered host in submitPlan
      await expect(
        services.crew.submitPlan(caller(planner.id), runId, [
          { id: 'bad', description: 'rogue host task', dependsOn: [], host: 'rogue-unregistered' },
        ]),
      ).rejects.toMatchObject({ code: 'INVALID_PLAN' });

      // 2. Submit valid multi-host plan:
      // - 'linux-api': default host (inherits LINUX_HOST_ID)
      // - 'mac-app': inherits MAC_HOST_ID from 'macos-builder' role in .postbox/crew.yaml
      // - 'mac-bench': explicit task.host override on built-in worker role using display name
      await services.crew.submitPlan(caller(planner.id), runId, [
        { id: 'linux-api', description: 'Build Linux backend', dependsOn: [] },
        {
          id: 'mac-app',
          description: 'Build macOS app bundle',
          dependsOn: [],
          role: 'macos-builder',
        },
        {
          id: 'mac-bench',
          description: 'Run macOS CoreAudio benchmark',
          dependsOn: ['mac-app'],
          host: MAC_HOST_NAME,
        },
      ]);
      await new Promise((r) => setTimeout(r, 30));

      // Canonicalized task hosts stored cleanly
      const linuxTask = store.getTask(DEFAULT_TENANT, `${runId}:linux-api`)!;
      const macAppTask = store.getTask(DEFAULT_TENANT, `${runId}:mac-app`)!;
      const macBenchTask = store.getTask(DEFAULT_TENANT, `${runId}:mac-bench`)!;
      expect(linuxTask.host).toBe(LINUX_HOST_ID);
      expect(macAppTask.host).toBe(MAC_HOST_ID);
      expect(macBenchTask.host).toBe(MAC_HOST_ID);

      // Spawned workers: one Linux 'worker' and one Mac 'macos-builder'
      const linuxWorkerReq = spawner.requests.find(
        (r) => r.role === 'worker' && r.host === LINUX_HOST_ID,
      )!;
      const macBuilderReq = spawner.requests.find(
        (r) => r.role === 'macos-builder' && r.host === MAC_HOST_ID,
      )!;
      expect(linuxWorkerReq).toBeDefined();
      expect(macBuilderReq).toBeDefined();
      expect(macBuilderReq.hostRepoPath).toBe('/Users/egv/dev/tone');
      expect(macBuilderReq.allowRemoteRepoPath).toBe(true);

      const members = store.listCrewMembers(runId);
      const linuxWorker = members.find((m) => m.role === 'worker' && m.host === LINUX_HOST_ID)!;
      const macBuilder = members.find((m) => m.role === 'macos-builder' && m.host === MAC_HOST_ID)!;
      expect(linuxWorker.environmentId).toBeTruthy();
      expect(macBuilder.environmentId).toBeTruthy();
      expect(linuxWorker.environmentId).not.toBe(macBuilder.environmentId);

      // Host isolation on claimTask: Linux worker claims linux-api, gets null when only mac-app remains
      const claimedLinux = services.crew.claimTask(caller(linuxWorker.id), runId);
      expect(claimedLinux?.id).toBe(`${runId}:linux-api`);
      expect(services.crew.claimTask(caller(linuxWorker.id), runId)).toBeNull();

      // Mac builder claims mac-app and records workerHost + workerEnvironmentId
      const claimedMac = services.crew.claimTask(caller(macBuilder.id), runId);
      expect(claimedMac?.id).toBe(`${runId}:mac-app`);
      const afterClaimMac = store.getTask(DEFAULT_TENANT, `${runId}:mac-app`)!;
      expect(afterClaimMac.workerHost).toBe(MAC_HOST_ID);
      expect(afterClaimMac.workerEnvironmentId).toBe(macBuilder.environmentId);

      // Complete mac-app -> spawns a Reviewer paired to MAC_HOST_ID + macBuilder.environmentId!
      await services.crew.reportOutcome(
        caller(macBuilder.id),
        runId,
        `${runId}:mac-app`,
        'completed',
      );
      await new Promise((r) => setTimeout(r, 30));

      const macReviewerReq = spawner.requests.find(
        (r) =>
          r.role === 'reviewer' &&
          r.host === MAC_HOST_ID &&
          r.environmentId === macBuilder.environmentId,
      );
      expect(macReviewerReq).toBeDefined();

      // Complete linux-api as well -> spawns a Linux Reviewer paired to LINUX_HOST_ID + linuxWorker.environmentId
      await services.crew.reportOutcome(
        caller(linuxWorker.id),
        runId,
        `${runId}:linux-api`,
        'completed',
      );
      await new Promise((r) => setTimeout(r, 30));

      const allReviewers = store.listCrewMembers(runId).filter((m) => m.role === 'reviewer');
      const macReviewer = allReviewers.find(
        (m) => m.host === MAC_HOST_ID && m.environmentId === macBuilder.environmentId,
      )!;
      const linuxReviewer = allReviewers.find(
        (m) => m.host === LINUX_HOST_ID && m.environmentId === linuxWorker.environmentId,
      )!;
      expect(macReviewer).toBeDefined();
      expect(linuxReviewer).toBeDefined();

      // Cross-host / wrong-worktree reviewer CANNOT review mac-app
      await expect(
        services.crew.submitReview(
          caller(linuxReviewer.id),
          runId,
          `${runId}:mac-app`,
          'SHIP',
          'wrong host reviewer',
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Paired Mac reviewer requests NEEDS_WORK -> sticky workerEnvironmentId preserved!
      await services.crew.submitReview(
        caller(macReviewer.id),
        runId,
        `${runId}:mac-app`,
        'NEEDS_WORK',
        'Fix bundle identifier in Info.plist',
      );
      await new Promise((r) => setTimeout(r, 30));

      const reworkTask = store.getTask(DEFAULT_TENANT, `${runId}:mac-app`)!;
      expect(reworkTask.state).toBe('ready');
      expect(reworkTask.workerHost).toBe(MAC_HOST_ID);
      expect(reworkTask.workerEnvironmentId).toBe(macBuilder.environmentId);

      // Another member on the same host but a DIFFERENT worktree cannot steal sticky rework
      const otherMacMember = {
        id: 'mem_other_mac_wt',
        tenantId: DEFAULT_TENANT,
        crewRunId: runId,
        role: 'macos-builder',
        bbThreadId: 'thr_other_mac_wt',
        host: MAC_HOST_ID,
        environmentId: 'env_different_worktree',
        state: 'active' as const,
        lastHeartbeatAt: null,
        currentActivity: null,
        createdAt: new Date().toISOString(),
      };
      store.insertCrewMember(otherMacMember);
      expect(services.crew.claimTask(caller(otherMacMember.id), runId)).toBeNull();

      // Original Mac builder (matching environmentId) reclaims rework, finishes, and Mac reviewer ships!
      const reclaimed = services.crew.claimTask(caller(macBuilder.id), runId);
      expect(reclaimed?.id).toBe(`${runId}:mac-app`);
      await services.crew.reportOutcome(
        caller(macBuilder.id),
        runId,
        `${runId}:mac-app`,
        'completed',
      );
      await services.crew.submitReview(
        caller(macReviewer.id),
        runId,
        `${runId}:mac-app`,
        'SHIP',
        'Bundle identifier fixed',
      );
      await new Promise((r) => setTimeout(r, 30));

      // Dependent task 'mac-bench' (built-in 'worker' role with explicit host: MAC_HOST_NAME) is now ready
      // and spawns a built-in 'worker' on MAC_HOST_ID!
      const macWorkerSpawned = spawner.requests.find(
        (r) => r.role === 'worker' && r.host === MAC_HOST_ID,
      );
      expect(macWorkerSpawned).toBeDefined();

      // Mission Control run detail exposes host on tasks
      const detail = services.crew.getRunDetail(caller('operator'), runId);
      const macCard = detail.tasks.find((t) => t.id === `${runId}:mac-app`)!;
      expect(macCard.host).toBe(MAC_HOST_ID);
      expect(macCard.workerHost).toBe(MAC_HOST_ID);
    });
  },
);

describe('BbCliSpawner & BB CLI host resolvers (046)', () => {
  it('validates host identifiers safely (Unicode & spaces allowed, flags/control chars rejected)', () => {
    expect(safeHost(MAC_HOST_NAME)).toBe(MAC_HOST_NAME);
    expect(safeHost(LINUX_HOST_ID)).toBe(LINUX_HOST_ID);
    expect(() => safeHost('--evil-flag')).toThrowError(PostboxError);
    expect(() => safeHost('-h')).toThrowError(PostboxError);
    expect(() => safeHost('bad\nhost')).toThrowError(PostboxError);
    expect(() => safeHost('   ')).toThrowError(PostboxError);
  });

  it('passes --host, reuses --environment for paired worktree reviewers, falls back cwd for remote paths, and parses environmentId', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-spawner-046-')));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const logPath = join(dir, 'spawn-call.json');
    const fakeBb = join(dir, 'fake-bb');
    writeFileSync(
      fakeBb,
      `#!${process.execPath}
const fs = require('fs');
let stdin = '';
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), stdin }));
  process.stdout.write(JSON.stringify({ id: 'thr_mac_rev_1', environmentId: 'env_mac_wt_42' }));
});
`,
    );
    chmodSync(fakeBb, 0o755);

    const spawner = new BbCliSpawner(fakeBb);
    const res = await spawner.spawn({
      crewRunId: 'run_1',
      tenantId: DEFAULT_TENANT,
      role: 'reviewer',
      memberActorId: 'mem_rev_1',
      brief: 'Review macOS build',
      workingContext: {
        repoPath: '/nonexistent/local/path',
        isolation: 'worktree',
        bbProject: 'proj_multi',
      },
      host: MAC_HOST_NAME,
      environmentId: 'env_mac_wt_42',
      hostRepoPath: '/Users/egv/dev/tone',
      allowRemoteRepoPath: true,
      promptTemplate: 'Inspect {workingContextPath}',
    });

    expect(res).toEqual({
      bbThreadId: 'thr_mac_rev_1',
      environmentId: 'env_mac_wt_42',
      host: MAC_HOST_NAME,
    });
    const recorded = JSON.parse(readFileSync(logPath, 'utf8')) as {
      args: string[];
      cwd: string;
      stdin: string;
    };
    expect(recorded.cwd).toBe(realpathSync(process.cwd()));
    expect(
      recorded.args.slice(recorded.args.indexOf('--host'), recorded.args.indexOf('--host') + 2),
    ).toEqual(['--host', MAC_HOST_NAME]);
    expect(
      recorded.args.slice(
        recorded.args.indexOf('--environment'),
        recorded.args.indexOf('--environment') + 2,
      ),
    ).toEqual(['--environment', 'env_mac_wt_42']);
    expect(recorded.args).not.toContain('--new-environment');
  });

  it('resolves project hosts and remote-thread defaultHost via bb CLI JSON output', async () => {
    const localDir = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-resolver-046-')));
    cleanup.push(() => rmSync(localDir, { recursive: true, force: true }));
    const fakeBb = join(localDir, 'fake-bb');
    writeFileSync(
      fakeBb,
      `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args.startsWith('project list')) {
  process.stdout.write(JSON.stringify([{
    id: 'proj_multi',
    sources: [
      { type: 'local_path', hostId: ${JSON.stringify(LINUX_HOST_ID)}, path: ${JSON.stringify(localDir)}, isDefault: true },
      { type: 'local_path', hostId: ${JSON.stringify(MAC_HOST_ID)}, path: '/Users/egv/dev/tone', isDefault: false }
    ]
  }]));
} else if (args.startsWith('machine list')) {
  process.stdout.write(JSON.stringify([
    { id: ${JSON.stringify(LINUX_HOST_ID)}, name: ${JSON.stringify(LINUX_HOST_NAME)} },
    { id: ${JSON.stringify(MAC_HOST_ID)}, name: ${JSON.stringify(MAC_HOST_NAME)} }
  ]));
} else if (args.startsWith('thread show')) {
  process.stdout.write(JSON.stringify({
    projectId: 'proj_multi',
    environment: { hostId: ${JSON.stringify(MAC_HOST_ID)}, path: '/Users/egv/dev/tone' }
  }));
} else {
  process.exit(1);
}
`,
    );
    chmodSync(fakeBb, 0o755);

    const projectResolver = new BbCliProjectResolver(fakeBb);
    const hosts = await projectResolver.resolveProjectHosts({ bbProject: 'proj_multi' });
    expect(hosts).toEqual([
      {
        hostId: LINUX_HOST_ID,
        hostName: LINUX_HOST_NAME,
        repoPath: localDir,
        isDefault: true,
      },
      {
        hostId: MAC_HOST_ID,
        hostName: MAC_HOST_NAME,
        repoPath: '/Users/egv/dev/tone',
        isDefault: false,
      },
    ]);

    const threadResolver = new BbCliThreadResolver(fakeBb);
    const resolved = await threadResolver.resolve('thr_on_mac');
    expect(resolved).toEqual({
      repoPath: localDir,
      projectId: 'proj_multi',
      defaultHost: MAC_HOST_ID,
    });
  });
});

describe.each(['memory', 'sqlite'] as const)(
  'Shared Runner Pool capability tags & task routing (%s store, 046)',
  (kind) => {
    it('scopes invites with allowedCapabilities, validates join capabilities (keeping qa role-gated), and routes capability-tagged tasks', async () => {
      const f = await coordinationHarness(kind);
      cleanup.push(f.close);

      const database = kind === 'sqlite' ? new Database(f.dbPath) : undefined;
      const store = database ? new SqliteStore(f.dbPath, () => database) : f.store;
      if (database) cleanup.push(() => store.close());

      const verifyGitHubIdentity = vi.fn(async (token: string) => {
        if (token === 'gh-mac') return { githubUserId: '1001', githubLogin: 'mac-dev' };
        if (token === 'gh-linux') return { githubUserId: '1002', githubLogin: 'linux-dev' };
        return null;
      });

      const services = buildServices(f.services.config, store, f.clock);
      const app = buildApp(services);
      const invites = new PoolInvitesService({
        coordinatorUrl: f.baseUrl,
        binaryBaseUrl: 'https://artifacts.example/releases',
        verifyGitHubIdentity,
        shared: f.shared,
        clock: f.clock,
        store,
        database,
        bus: services.bus,
        wakeup: services.wakeup,
      });
      registerPoolJoinRoutes(app, invites);
      cleanup.push(() => app.close());

      // 1. Create macOS invite (allowedRoles: ['dev'], allowedCapabilities: ['macos', 'xcode'])
      const macInviteRes = await app.inject({
        method: 'POST',
        url: '/v1/shared/invites',
        headers: { authorization: `Bearer ${tokens.operator}` },
        payload: {
          repoScope: 'Owner/Repo',
          allowedRoles: ['dev'],
          allowedCapabilities: ['macos', 'xcode'],
          maxSlotsCeiling: 2,
          expiresInSeconds: 300,
        },
      });
      expect(macInviteRes.statusCode, macInviteRes.body).toBe(201);
      const macInvite = macInviteRes.json() as PoolInviteCreated;
      expect(macInvite.invite.allowedCapabilities).toEqual(['macos', 'xcode']);

      // Reject unauthorized capability ('cuda') on join
      const badCapJoin = await app.inject({
        method: 'POST',
        url: '/v1/shared/join',
        payload: {
          inviteCode: macInvite.inviteCode,
          githubToken: 'gh-mac',
          hostId: 'host-mac-1',
          hostLabel: 'Mac Studio',
          providers: ['claude-code'],
          capabilities: ['macos', 'cuda'],
          maxSlots: 2,
          ramAvailableMb: 16384,
        },
      });
      expect(badCapJoin.statusCode, badCapJoin.body).toBe(403);

      // Reject 'qa' capability when 'qa' is not in allowedRoles
      const badQaJoin = await app.inject({
        method: 'POST',
        url: '/v1/shared/join',
        payload: {
          inviteCode: macInvite.inviteCode,
          githubToken: 'gh-mac',
          hostId: 'host-mac-1',
          hostLabel: 'Mac Studio',
          providers: ['claude-code'],
          capabilities: ['qa'],
          maxSlots: 2,
          ramAvailableMb: 16384,
        },
      });
      expect(badQaJoin.statusCode, badQaJoin.body).toBe(403);

      // Valid join without explicit capabilities inherits ['macos', 'xcode']
      const macJoinRes = await app.inject({
        method: 'POST',
        url: '/v1/shared/join',
        payload: {
          inviteCode: macInvite.inviteCode,
          githubToken: 'gh-mac',
          hostId: 'host-mac-1',
          hostLabel: 'Mac Studio',
          providers: ['claude-code'],
          maxSlots: 2,
          ramAvailableMb: 16384,
        },
      });
      expect(macJoinRes.statusCode, macJoinRes.body).toBe(201);
      const macJoined = macJoinRes.json() as PoolJoinResult;
      expect(macJoined.config.capabilities).toEqual(['macos', 'xcode']);

      // 2. Create Linux invite (allowedCapabilities: ['linux', 'docker']) and join with subset ['linux']
      const linuxInviteRes = await app.inject({
        method: 'POST',
        url: '/v1/shared/invites',
        headers: { authorization: `Bearer ${tokens.operator}` },
        payload: {
          repoScope: 'Owner/Repo',
          allowedRoles: ['dev', 'qa'],
          allowedCapabilities: ['linux', 'docker'],
          maxSlotsCeiling: 2,
          expiresInSeconds: 300,
        },
      });
      expect(linuxInviteRes.statusCode, linuxInviteRes.body).toBe(201);
      const linuxInvite = linuxInviteRes.json() as PoolInviteCreated;

      const linuxJoinRes = await app.inject({
        method: 'POST',
        url: '/v1/shared/join',
        payload: {
          inviteCode: linuxInvite.inviteCode,
          githubToken: 'gh-linux',
          hostId: 'host-linux-1',
          hostLabel: 'Linux Box',
          providers: ['codex'],
          capabilities: ['linux'],
          maxSlots: 2,
          ramAvailableMb: 16384,
        },
      });
      expect(linuxJoinRes.statusCode, linuxJoinRes.body).toBe(201);
      const linuxJoined = linuxJoinRes.json() as PoolJoinResult;
      // 'qa' is preserved from allowedRoles alongside narrowed ['linux'] capability!
      expect(linuxJoined.config.capabilities).toEqual(['qa', 'linux']);

      // 3. Register both hosts in SharedCrewService and verify capability-gated inbox + claiming
      const regMac = await app.inject({
        method: 'POST',
        url: '/v1/shared/hosts/register',
        headers: { authorization: `Bearer ${macJoined.runnerToken}` },
        payload: {
          ...registerInput('reg-mac-046'),
          hostId: 'host-mac-1',
          agentId: 'agent-mac-1',
          bootId: 'boot-mac-1',
          roles: macJoined.config.roles,
          capabilities: macJoined.config.capabilities,
          workspaceIds: macJoined.workspaces.map((w) => w.id),
          maxConcurrent: macJoined.config.maxSlots,
          provider: macJoined.config.providers[0],
        },
      });
      expect(regMac.statusCode, regMac.body).toBe(200);
      const macSession = regMac.json() as { sessionId: string; generation: number };

      const regLinux = await app.inject({
        method: 'POST',
        url: '/v1/shared/hosts/register',
        headers: { authorization: `Bearer ${linuxJoined.runnerToken}` },
        payload: {
          ...registerInput('reg-linux-046'),
          hostId: 'host-linux-1',
          agentId: 'agent-linux-1',
          bootId: 'boot-linux-1',
          roles: linuxJoined.config.roles,
          capabilities: linuxJoined.config.capabilities,
          workspaceIds: linuxJoined.workspaces.map((w) => w.id),
          maxConcurrent: linuxJoined.config.maxSlots,
          provider: linuxJoined.config.providers[0],
        },
      });
      expect(regLinux.statusCode, regLinux.body).toBe(200);
      const linuxSession = regLinux.json() as { sessionId: string; generation: number };

      // Publish a macOS-only task on the shared run
      const macTaskId = f.publishFixtureWork('xcode-archive', ['macos', 'xcode']);

      // Linux runner's inbox filters out the macOS-only task
      const linuxInboxRes = await app.inject({
        method: 'POST',
        url: '/v1/shared/inbox',
        headers: { authorization: `Bearer ${linuxJoined.runnerToken}` },
        payload: {
          contractVersion: '1.0',
          correlationId: 'inbox-linux-046',
          scopeId: 'scope',
          sessionId: linuxSession.sessionId,
          generation: linuxSession.generation,
          role: 'worker',
          limit: 100,
          waitMs: 0,
        },
      });
      expect(linuxInboxRes.statusCode, linuxInboxRes.body).toBe(200);
      const linuxDeliveries = (linuxInboxRes.json() as { deliveries: Invitation[] }).deliveries;
      expect(linuxDeliveries.find((d) => d.taskId === macTaskId)).toBeUndefined();

      // macOS runner's inbox receives the macOS-only task!
      const macInboxRes = await app.inject({
        method: 'POST',
        url: '/v1/shared/inbox',
        headers: { authorization: `Bearer ${macJoined.runnerToken}` },
        payload: {
          contractVersion: '1.0',
          correlationId: 'inbox-mac-046',
          scopeId: 'scope',
          sessionId: macSession.sessionId,
          generation: macSession.generation,
          role: 'worker',
          limit: 100,
          waitMs: 0,
        },
      });
      expect(macInboxRes.statusCode, macInboxRes.body).toBe(200);
      const macDeliveries = (macInboxRes.json() as { deliveries: Invitation[] }).deliveries;
      const macTaskInvite = macDeliveries.find((d) => d.taskId === macTaskId)!;
      expect(macTaskInvite).toBeDefined();

      // Even if Linux runner tries to claim macTaskInvite directly, /v1/shared/claims rejects it!
      const linuxClaimMac = await app.inject({
        method: 'POST',
        url: '/v1/shared/claims',
        headers: { authorization: `Bearer ${linuxJoined.runnerToken}` },
        payload: {
          ...envelope('linux-claims-mac-046'),
          runId: f.runId,
          sessionId: linuxSession.sessionId,
          generation: linuxSession.generation,
          invitationMessageId: macTaskInvite.messageId,
          kind: 'work',
          taskId: macTaskId,
          expectedAttempt: 0,
          processInstanceId: 'proc-linux-1',
        },
      });
      expect([403, 409]).toContain(linuxClaimMac.statusCode);

      // macOS runner claims the macOS task cleanly!
      const macClaimMac = await app.inject({
        method: 'POST',
        url: '/v1/shared/claims',
        headers: { authorization: `Bearer ${macJoined.runnerToken}` },
        payload: {
          ...envelope('mac-claims-mac-046'),
          runId: f.runId,
          sessionId: macSession.sessionId,
          generation: macSession.generation,
          invitationMessageId: macTaskInvite.messageId,
          kind: 'work',
          taskId: macTaskId,
          expectedAttempt: 0,
          processInstanceId: 'proc-mac-1',
        },
      });
      expect(macClaimMac.statusCode, macClaimMac.body).toBe(200);
      const assigned = macClaimMac.json() as Assignment;
      expect(assigned.taskId).toBe(macTaskId);
    });
  },
);
