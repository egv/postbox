import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as yaml } from 'yaml';
import {
  computeInputsDigest,
  computeProfileDigest,
  createLinuxCgroupBwrapBoundary,
  validateApprovedProfileManifest,
  type ApprovedProbeHandlerRegistry,
  type ApprovedProfileManifest,
  type ApprovedSandboxBoundary,
  type SandboxLaunchOutcome,
  type SandboxLaunchSpec,
} from '../../src/adapters/verification-profiles';
import { SharedRunner } from '../../src/adapters/shared-runner';
import { sharedCatalog } from '../../src/contracts/shared';
import type { SharedGitHubExtendedApi } from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import * as SharedServiceModule from '../../src/services/shared';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeWaker } from '../helpers';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import {
  envelope,
  grantInput,
  mcpResult,
  paths,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

const exec = promisify(execFile);
const SANDBOX_ID = 'linux-cgroup-bwrap-v1';

function isExecutableFile(binPath: string): boolean {
  try {
    const st = statSync(realpathSync(binPath));
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function hasRealLinuxSandboxPrereqs(): boolean {
  if (process.platform !== 'linux') return false;
  if (!isExecutableFile('/usr/bin/bwrap')) return false;
  if (!isExecutableFile('/usr/bin/systemd-run')) return false;
  if (!isExecutableFile('/usr/bin/systemctl')) return false;
  if (!process.env.DBUS_SESSION_BUS_ADDRESS || !process.env.XDG_RUNTIME_DIR) return false;
  return true;
}

const REAL_SANDBOX_AVAILABLE = hasRealLinuxSandboxPrereqs();
const SECRET_CANARY = 'RAW_SECRET_CANARY_B1_B4_DO_NOT_LEAK';
const ARTIFACT_ORIGIN = 'https://artifacts.example';
const digest = (seed: string) => createHash('sha256').update(seed).digest('hex');

type Rec = Record<string, unknown>;
type Delivery = {
  kind: string;
  runId: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  reviewedIntegrationSha?: string;
  messageId: string;
};

type PureStageDeriver = (
  policy: unknown,
  input: {
    issueLabels?: readonly string[];
    plannedPaths?: readonly string[];
    actualPaths: readonly string[];
    currentChecks?: readonly string[];
    stage: 'work' | 'review' | 'qa';
  },
) => string[];

type PathGatePredicate = (policy: unknown, stage: 'work' | 'review' | 'qa') => boolean;

const deriveStageChecksWithActualPaths = () =>
  (SharedServiceModule as Record<string, unknown>)
    .deriveStageChecksWithActualPaths as PureStageDeriver;
const hasUnverifiablePathChecks = () =>
  (SharedServiceModule as Record<string, unknown>).hasUnverifiablePathChecks as PathGatePredicate;

function createFakeSandboxBoundary(
  id: string,
  runBounded: (spec: SandboxLaunchSpec) => Promise<SandboxLaunchOutcome>,
): ApprovedSandboxBoundary {
  return {
    id,
    supportsNetworkModes: ['none'],
    enforcesReadOnlyInput: true,
    enforcesDisposableScratchOutsideCheckout: true,
    enforcesNoGitMetadata: true,
    enforcesNoHostCredentials: true,
    maxMemoryMb: 1_024,
    maxCpus: 4,
    maxPidsLimit: 128,
    maxOutputBytes: 64 * 1024,
    runBounded,
  };
}

function buildManifest(
  overrides: {
    checkId: string;
    probeRef: string;
    executorRef: string;
    requiredCapabilities: string[];
    inputs?: Record<string, unknown>;
    profileVersion?: string;
    resourceBounds?: ApprovedProfileManifest['resourceBounds'];
  },
  registry: ApprovedProbeHandlerRegistry,
): ApprovedProfileManifest {
  const inputs = overrides.inputs ?? { mode: 'smoke', strict: true };
  const body = {
    checkId: overrides.checkId,
    profileVersion: overrides.profileVersion ?? '1.0.0',
    inputs,
    inputsDigest: computeInputsDigest(inputs),
    requiredCapabilities: overrides.requiredCapabilities,
    resourceBounds: overrides.resourceBounds ?? {
      timeoutMs: 2_000,
      memoryMb: 256,
      cpus: 1,
      pidsLimit: 32,
      maxOutputBytes: 4_096,
    },
    isolation: {
      network: 'none' as const,
      readOnlyInput: true as const,
      scratchMode: 'disposable_outside_checkout' as const,
      noGitMetadata: true as const,
      noHostCredentials: true as const,
      sandboxBoundary: SANDBOX_ID,
    },
    expectedEvidence: [{ kind: 'smoke_receipt', requiredDigests: ['summary'] }],
    probeRef: overrides.probeRef,
    executorRef: overrides.executorRef,
  };
  const profileDigest = computeProfileDigest(
    body as Omit<ApprovedProfileManifest, 'profileDigest'>,
  );
  return validateApprovedProfileManifest({ ...body, profileDigest }, registry);
}

function pinForManifest(manifest: ApprovedProfileManifest) {
  return {
    profileVersion: manifest.profileVersion,
    profileDigest: manifest.profileDigest,
    inputsDigest: manifest.inputsDigest,
    ...(manifest.requiredCapabilities.length > 0
      ? { requiredCapabilities: [...manifest.requiredCapabilities] }
      : {}),
  };
}

function okOutcome(seed: string): SandboxLaunchOutcome {
  return {
    kind: 'exited',
    exitCode: 0,
    signal: null,
    stdout: JSON.stringify({
      ready: true,
      outcome: 'pass',
      reason: 'verified_pass',
      evidenceDigest: computeInputsDigest({ seed }),
    }),
    timedOut: false,
    outputTruncated: false,
    reaped: true,
  };
}

function failWithSecretOutcome(): SandboxLaunchOutcome {
  return {
    kind: 'exited',
    exitCode: 1,
    signal: null,
    stdout: `probe failed: ${SECRET_CANARY}`,
    timedOut: false,
    outputTruncated: false,
    reaped: true,
  };
}

function deniedOutcome(): SandboxLaunchOutcome {
  return {
    kind: 'spawn_error',
    code: 'EACCES',
    reaped: true,
  };
}

async function initWorkspaceRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  await exec('/usr/bin/git', ['init', '--quiet', dir]);
  await exec('/usr/bin/git', ['config', '--local', 'postbox.repositoryId', '20'], { cwd: dir });
}

function outcomePayload(
  seed: string,
  runId: string,
  session: { sessionId: string; generation: number },
  lease: Rec,
  taskId: string,
  checkNames: string[],
): Rec {
  const sourceDigest = digest(`src:${seed}`);
  const evidenceDigest = digest(`ev:${seed}`);
  const checks = checkNames.map((name) => ({
    name,
    status: 'pass',
    evidenceDigest: digest(`chk:${seed}:${name}`),
  }));
  const artifacts = [
    {
      kind: 'source',
      uri: `${ARTIFACT_ORIGIN}/${seed}/source.tar.gz`,
      digest: sourceDigest,
      shareWithTaskIds: [taskId],
    },
    {
      kind: 'evidence',
      uri: `${ARTIFACT_ORIGIN}/${seed}/evidence.json`,
      digest: evidenceDigest,
      shareWithTaskIds: [taskId],
    },
    ...checks.map((check) => ({
      kind: 'evidence',
      uri: `${ARTIFACT_ORIGIN}/${seed}/check-${encodeURIComponent(check.name)}.log`,
      digest: check.evidenceDigest,
      shareWithTaskIds: [taskId],
    })),
  ];
  return {
    ...envelope(`outcome-${seed}`),
    runId,
    sessionId: session.sessionId,
    generation: session.generation,
    processInstanceId: String(lease.processInstanceId),
    assignmentId: String(lease.assignmentId),
    token: String(lease.token),
    taskId,
    attempt: Number(lease.attempt),
    outcome: 'completed',
    sourceDigest,
    evidenceDigest,
    checks,
    artifacts,
  };
}

interface DynamicProxy {
  url: string;
  capturedResponses: Array<{ path: string; req: Rec; status: number; body: Rec }>;
  setUpstream: (url: string) => void;
  pauseNext: (
    path: string,
    predicate?: (body: Rec) => boolean,
  ) => { hit: Promise<void>; release: () => void };
  close: () => Promise<void>;
}

async function createDynamicProxy(initialUpstreamUrl: string): Promise<DynamicProxy> {
  let upstreamUrl = initialUpstreamUrl;
  const capturedResponses: Array<{ path: string; req: Rec; status: number; body: Rec }> = [];
  let activePause: {
    path: string;
    predicate?: (body: Rec) => boolean;
    hit: Promise<void>;
    markHit: () => void;
    gate: Promise<void>;
    release: () => void;
  } | null = null;

  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const rawBody = await readBody(req);
      const parsedPath = (req.url ?? '/').split('?')[0] ?? '/';
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Rec) : {};

      if (
        activePause &&
        activePause.path === parsedPath &&
        (!activePause.predicate || activePause.predicate(parsedBody))
      ) {
        const currentPause = activePause;
        currentPause.markHit();
        await currentPause.gate;
      }

      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k === 'host' || k === 'content-length' || v === undefined) continue;
        headers[k] = Array.isArray(v) ? v.join(', ') : v;
      }
      const upstream = await fetch(`${upstreamUrl}${req.url ?? '/'}`, {
        method: req.method ?? 'POST',
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
      });
      const text = await upstream.text();
      if (
        parsedPath === paths.claim &&
        (upstream.headers.get('content-type') ?? '').includes('application/json') &&
        text.length > 0
      ) {
        capturedResponses.push({
          path: parsedPath,
          req: parsedBody,
          status: upstream.status,
          body: JSON.parse(text) as Rec,
        });
      }
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
      });
      res.end(text);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'PROXY_ERROR', message: String(error) }));
      }
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('proxy address missing');

  return {
    url: `http://127.0.0.1:${addr.port}`,
    capturedResponses,
    setUpstream(url: string) {
      upstreamUrl = url;
    },
    pauseNext(path: string, predicate?: (body: Rec) => boolean) {
      let releaseFn = () => {};
      let markHitFn = () => {};
      const hit = new Promise<void>((resolve) => {
        markHitFn = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseFn = resolve;
      });
      const entry = {
        path,
        predicate,
        hit,
        markHit: markHitFn,
        gate,
        release: () => {
          releaseFn();
          if (activePause === entry) activePause = null;
        },
      };
      activePause = entry;
      return { hit: entry.hit, release: entry.release };
    },
    async close() {
      if (activePause) activePause.release();
      server.close();
      await once(server, 'close');
    },
  };
}

function createReopenableCoordinator(h: GitHubHarness, kind: 'memory' | 'sqlite') {
  const addr = h.app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('coordinator address missing');
  let store = h.store;
  let services = h.services;
  let baseUrl = `http://127.0.0.1:${addr.port}`;
  const reopened: Array<{ app: ReturnType<typeof buildApp>; store: SqliteStore }> = [];

  const request = async (operation: string, body: unknown, token: string = tokens.operator) => {
    const route =
      paths[operation] ?? (operation === 'qa_submit' ? '/v1/shared/qa/verdicts' : undefined);
    if (!route) throw new Error(`unknown route ${operation}`);
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Rec };
  };

  const reopen = async () => {
    if (kind !== 'sqlite') throw new Error('reopen is only supported on sqlite');
    await services.shared!.webhooks.stop();
    const nextStore = new SqliteStore(h.dbPath);
    const nextServices = buildServices(
      h.services.config,
      nextStore,
      h.clock,
      h.spawner,
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const nextApp = buildApp(nextServices);
    const nextUrl = await nextApp.listen({ port: 0, host: '127.0.0.1' });
    reopened.push({ app: nextApp, store: nextStore });
    store = nextStore;
    services = nextServices;
    baseUrl = nextUrl;
    return { store: nextStore, services: nextServices, baseUrl: nextUrl };
  };

  const close = async () => {
    while (reopened.length > 0) {
      const entry = reopened.pop()!;
      await entry.app.close();
      entry.store.close();
    }
  };

  return {
    get store() {
      return store;
    },
    get services() {
      return services;
    },
    get baseUrl() {
      return baseUrl;
    },
    request,
    reopen,
    close,
  };
}

function getSession(runner: SharedRunner): { sessionId: string; generation: number } {
  return (runner as unknown as { session: { sessionId: string; generation: number } }).session;
}

describe.each(['memory', 'sqlite'] as const)(
  'B1-B4 combined readiness and placement integration (%s)',
  (kind) => {
    const originalRepoPaths = process.env.POSTBOX_SHARED_REPO_PATHS;
    const tempRoots: string[] = [];

    afterEach(() => {
      if (originalRepoPaths === undefined) {
        delete process.env.POSTBOX_SHARED_REPO_PATHS;
      } else {
        process.env.POSTBOX_SHARED_REPO_PATHS = originalRepoPaths;
      }
      while (tempRoots.length > 0) {
        rmSync(tempRoots.pop()!, { recursive: true, force: true });
      }
    });

    it('enforces repo-only pinned policy, post-edit change_amend, successful/error HTTP+MCP parity, pending long-poll wake, real SQLite reopen, and automatic claim without leakage or attempt burn', async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-b1-b4-combined-')));
      tempRoots.push(root);

      const repoCheckout = join(root, 'repo-checkout');
      const crewYamlPath = join(repoCheckout, '.postbox', 'crew.yaml');
      mkdirSync(join(repoCheckout, '.postbox'), { recursive: true });

      const workCheckId = 'synth.rig-work';
      const qaCheckId = 'synth.rig-qa';
      const pathCheckId = 'synth.path-add';
      const synthCap = 'synth-rig';

      const executorCalls: string[] = [];
      let runnerAHealthy = true;
      let probeSeqA = 0;

      const registryA: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.rig-work': { executablePath: '/usr/bin/env', args: ['rig-work'] },
          'probe.rig-qa': { executablePath: '/usr/bin/env', args: ['rig-qa'] },
          'probe.path-add': { executablePath: '/usr/bin/env', args: ['path-add'] },
        },
        executors: new Set(['exec.rig-work', 'exec.rig-qa', 'exec.path-add']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async (spec) => {
            const label = spec.args[0] ?? 'unknown';
            if (label.startsWith('exec.')) {
              executorCalls.push(label);
              throw new Error('executor must never run during readiness probing');
            }
            if (label === 'rig-work') {
              probeSeqA += 1;
              return runnerAHealthy ? okOutcome(`a-${probeSeqA}`) : failWithSecretOutcome();
            }
            return failWithSecretOutcome();
          }),
        },
      };

      const registryB: ApprovedProbeHandlerRegistry = {
        probes: {
          'probe.rig-work': { executablePath: '/usr/bin/env', args: ['rig-work'] },
        },
        executors: new Set(['exec.rig-work']),
        sandboxBoundaries: {
          [SANDBOX_ID]: createFakeSandboxBoundary(SANDBOX_ID, async () => deniedOutcome()),
        },
      };

      const workManifest = buildManifest(
        {
          checkId: workCheckId,
          probeRef: 'probe.rig-work',
          executorRef: 'exec.rig-work',
          requiredCapabilities: [synthCap],
        },
        registryA,
      );
      const qaManifest = buildManifest(
        {
          checkId: qaCheckId,
          probeRef: 'probe.rig-qa',
          executorRef: 'exec.rig-qa',
          requiredCapabilities: [synthCap],
        },
        registryA,
      );
      const pathManifest = buildManifest(
        {
          checkId: pathCheckId,
          probeRef: 'probe.path-add',
          executorRef: 'exec.path-add',
          requiredCapabilities: [synthCap],
        },
        registryA,
      );

      // Rules live ONLY in .postbox/crew.yaml so POSTBOX_SHARED_REPO_PATHS checkout read is required.
      writeFileSync(
        crewYamlPath,
        yaml({
          placement: {
            policyVersion: 'combined-v1',
            checks: {
              [workCheckId]: pinForManifest(workManifest),
              [qaCheckId]: pinForManifest(qaManifest),
              [pathCheckId]: pinForManifest(pathManifest),
            },
            rules: [
              {
                id: 'rig-work-path',
                match: { paths: ['src/gated/**'], roles: ['dev'] },
                requireChecks: [workCheckId],
              },
              {
                id: 'rig-qa-only',
                match: { labels: ['qa-gate'], roles: ['qa'] },
                requireChecks: [qaCheckId],
              },
              {
                id: 'critical-path-add',
                match: { paths: ['src/critical/**'], roles: ['dev'] },
                requireChecks: [pathCheckId],
              },
            ],
          },
        }),
      );
      process.env.POSTBOX_SHARED_REPO_PATHS = `owner/repo=${repoCheckout}`;

      const h = await githubHarness(kind);
      const coordinator = createReopenableCoordinator(h, kind);
      const proxy = await createDynamicProxy(coordinator.baseUrl);
      const wsPlanner = join(root, 'ws-planner');
      const wsRunnerA = join(root, 'ws-runner-a');
      const wsRunnerB = join(root, 'ws-runner-b');
      await initWorkspaceRepo(wsPlanner);
      await initWorkspaceRepo(wsRunnerA);
      await initWorkspaceRepo(wsRunnerB);

      const credA = join(root, 'cred-a');
      const credB = join(root, 'cred-b');
      const noopProvider = join(root, 'noop-provider.mjs');
      await writeFile(credA, tokens.contributor, { mode: 0o600 });
      await writeFile(credB, tokens.other, { mode: 0o600 });
      await writeFile(noopProvider, 'setInterval(() => {}, 60_000);\n', 'utf8');

      const runnerA = new SharedRunner(
        {
          coordinatorUrl: proxy.url,
          credentialFile: credA,
          scopeId: 'scope',
          hostId: 'host-runner-a',
          agentId: 'agent-runner-a',
          capabilities: ['linux', synthCap],
          maxConcurrent: 3,
          artifactOrigins: [],
          workspaces: [{ id: 'ws-a', root: wsRunnerA, repositoryId: '20', isolation: 'isolated' }],
          profiles: [
            {
              role: 'worker',
              provider: 'fake',
              transport: 'cli',
              executable: process.execPath,
              args: [noopProvider],
              allowedEnvKeys: [],
            },
          ],
        },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map([[workCheckId, workManifest]]),
            registry: registryA,
            ttlMs: 30_000,
          },
        },
      );

      const runnerB = new SharedRunner(
        {
          coordinatorUrl: proxy.url,
          credentialFile: credB,
          scopeId: 'scope',
          hostId: 'host-runner-b',
          agentId: 'agent-runner-b',
          capabilities: ['linux', synthCap],
          maxConcurrent: 2,
          artifactOrigins: [],
          workspaces: [{ id: 'ws-b', root: wsRunnerB, repositoryId: '20', isolation: 'isolated' }],
          profiles: [
            {
              role: 'worker',
              provider: 'fake',
              transport: 'cli',
              executable: process.execPath,
              args: [noopProvider],
              allowedEnvKeys: [],
            },
          ],
        },
        {
          now: () => h.clock.now().getTime(),
          verificationReadiness: {
            catalog: new Map([[workCheckId, workManifest]]),
            registry: registryB,
            ttlMs: 30_000,
          },
        },
      );

      try {
        const [contributor, other] = [h.shared.credentials[1]!, h.shared.credentials[2]!];
        contributor.capabilities = ['linux', synthCap];
        contributor.maxConcurrent = 6;
        contributor.workspaces.push({ id: 'ws-a', repositoryId: '20', isolation: 'isolated' });
        other.capabilities = ['linux', synthCap];
        other.maxConcurrent = 4;
        other.workspaces.push({ id: 'ws-b', repositoryId: '20', isolation: 'isolated' });

        // Scope holds ONLY trusted approval pins; rules MUST be read from mapped repo checkout.
        expect(
          (
            await coordinator.request(
              'scope_put',
              {
                ...scopeInput(),
                eligibleLabel: 'crew',
                allowedPoolIds: ['pool-a', 'pool-b'],
                maxConcurrent: 4,
                verificationPolicy: {
                  policyVersion: 'combined-v1',
                  checks: {
                    [workCheckId]: pinForManifest(workManifest),
                    [qaCheckId]: pinForManifest(qaManifest),
                    [pathCheckId]: pinForManifest(pathManifest),
                  },
                  rules: [],
                },
              },
              tokens.operator,
            )
          ).status,
        ).toBe(200);

        expect(
          (
            await coordinator.request(
              'grant_put',
              {
                ...grantInput(),
                roles: ['planner', 'worker', 'reviewer'],
                capabilities: ['linux', synthCap],
                workspaces: [workspace, { id: 'ws-a', repositoryId: '20', isolation: 'isolated' }],
                maxConcurrent: 6,
              },
              tokens.contributor,
            )
          ).status,
        ).toBe(200);
        expect(
          (
            await coordinator.request(
              'grant_put',
              {
                ...grantInput('grant-b'),
                poolId: 'pool-b',
                roles: ['worker'],
                capabilities: ['linux', synthCap],
                workspaces: [{ id: 'ws-b', repositoryId: '20', isolation: 'isolated' }],
                maxConcurrent: 4,
              },
              tokens.other,
            )
          ).status,
        ).toBe(200);

        // HTTP/MCP parity: 30 tools (21 original, blackboard, 4 verification tools, 2 pact tools, bulletin completion, and conflict reporting), including rejection and successful response parity.
        const mcpA = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });
        const listed = await mcpA.listTools();
        expect(sharedCatalog).toHaveLength(30);
        expect(listed.tools.map((t) => t.name).sort()).toEqual(
          sharedCatalog.map((t) => t.name).sort(),
        );

        const crossScopeOffer = {
          scopeId: 'other-scope',
          checkId: workCheckId,
          profileVersion: workManifest.profileVersion,
          profileDigest: workManifest.profileDigest,
          inputsDigest: workManifest.inputsDigest,
          requiredCapabilities: [synthCap],
          probedAt: new Date(h.clock.now().getTime() - 500).toISOString(),
          expiresAt: new Date(h.clock.now().getTime() + 10_000).toISOString(),
          probeDigest: digest('cross-scope-probe'),
        };
        const badHttpReg = await coordinator.request(
          'host_register',
          {
            ...registerInput('bad-cross-scope-http'),
            hostId: 'host-parity',
            agentId: 'agent-parity',
            bootId: 'boot-parity-http',
            roles: ['worker'],
            capabilities: ['linux', synthCap],
            workspaceIds: ['ws-a'],
            readiness: [crossScopeOffer],
          },
          tokens.contributor,
        );
        const badMcpReg = await mcpResult(mcpA, 'host_register', {
          ...registerInput('bad-cross-scope-mcp'),
          hostId: 'host-parity',
          agentId: 'agent-parity',
          bootId: 'boot-parity-mcp',
          roles: ['worker'],
          capabilities: ['linux', synthCap],
          workspaceIds: ['ws-a'],
          readiness: [crossScopeOffer],
        });
        expect(badHttpReg.status).toBe(403);
        expect(badMcpReg.isError).toBe(true);
        expect(badMcpReg.body.code).toBe(badHttpReg.body.code);

        // Role escalation guard: worker-only readiness offer cannot grant qa role over HTTP or MCP.
        const roleEscHttp = await coordinator.request(
          'host_register',
          {
            ...registerInput('role-esc-http'),
            hostId: 'host-role-esc',
            agentId: 'agent-role-esc',
            bootId: 'boot-role-esc-http',
            roles: ['qa'],
            capabilities: ['linux', synthCap],
            workspaceIds: ['ws-a'],
            readiness: [
              {
                ...crossScopeOffer,
                scopeId: 'scope',
                probeDigest: digest('role-esc-probe'),
              },
            ],
          },
          tokens.contributor,
        );
        const roleEscMcp = await mcpResult(mcpA, 'host_register', {
          ...registerInput('role-esc-mcp'),
          hostId: 'host-role-esc',
          agentId: 'agent-role-esc',
          bootId: 'boot-role-esc-mcp',
          roles: ['qa'],
          capabilities: ['linux', synthCap],
          workspaceIds: ['ws-a'],
          readiness: [
            {
              ...crossScopeOffer,
              scopeId: 'scope',
              probeDigest: digest('role-esc-probe'),
            },
          ],
        });
        expect(roleEscHttp.status).toBe(403);
        expect(roleEscMcp.isError).toBe(true);
        expect(roleEscMcp.body.code).toBe(roleEscHttp.body.code);

        // Successful HTTP/MCP response parity for host_register and heartbeat via exact-request retries.
        const validParityOffer1 = {
          scopeId: 'scope',
          checkId: workCheckId,
          profileVersion: workManifest.profileVersion,
          profileDigest: workManifest.profileDigest,
          inputsDigest: workManifest.inputsDigest,
          requiredCapabilities: [synthCap],
          probedAt: new Date(h.clock.now().getTime() - 200).toISOString(),
          expiresAt: new Date(h.clock.now().getTime() + 20_000).toISOString(),
          probeDigest: digest('parity-ok-reg-probe'),
        };
        const okRegPayload = {
          ...registerInput('parity-ok-reg'),
          hostId: 'host-parity-ok',
          agentId: 'agent-parity-ok',
          bootId: 'boot-parity-ok',
          roles: ['worker'],
          capabilities: ['linux', synthCap],
          workspaceIds: ['ws-a'],
          maxConcurrent: 1,
          readiness: [validParityOffer1],
        };
        const okHttpReg = await coordinator.request(
          'host_register',
          okRegPayload,
          tokens.contributor,
        );
        const okMcpReg = await mcpResult(mcpA, 'host_register', okRegPayload);
        expect(okHttpReg.status).toBe(200);
        expect(okMcpReg.isError).toBe(false);
        expect(okHttpReg.body.readiness).toEqual([validParityOffer1]);
        expect(okMcpReg.body).toEqual(okHttpReg.body);

        const paritySession = {
          sessionId: String(okHttpReg.body.sessionId),
          generation: Number(okHttpReg.body.generation),
        };
        const validParityOffer2 = {
          ...validParityOffer1,
          probedAt: new Date(h.clock.now().getTime()).toISOString(),
          expiresAt: new Date(h.clock.now().getTime() + 25_000).toISOString(),
          probeDigest: digest('parity-ok-hb-probe'),
        };
        const okHbPayload = {
          ...envelope('parity-ok-hb'),
          scopeId: 'scope',
          ...paritySession,
          activity: 'parity-ready',
          readiness: [validParityOffer2],
        };
        const okHttpHb = await coordinator.request('heartbeat', okHbPayload, tokens.contributor);
        const okMcpHb = await mcpResult(mcpA, 'heartbeat', okHbPayload);
        expect(okHttpHb.status).toBe(200);
        expect(okMcpHb.isError).toBe(false);
        expect(okHttpHb.body.readiness).toEqual([validParityOffer2]);
        expect(okMcpHb.body).toEqual(okHttpHb.body);

        // Withdraw parity probe session readiness so only runner-a satisfies workCheckId.
        const withdrawParityHb = await coordinator.request(
          'heartbeat',
          {
            ...envelope('parity-ok-withdraw'),
            scopeId: 'scope',
            ...paritySession,
            activity: 'parity-cleared',
            readiness: [],
          },
          tokens.contributor,
        );
        expect(withdrawParityHb.status).toBe(200);

        // Register a legacy (no readiness) worker session and a planner session via HTTP.
        const plannerReg = await coordinator.request(
          'host_register',
          {
            ...registerInput('planner-reg'),
            hostId: 'host-planner',
            agentId: 'agent-planner',
            bootId: 'boot-planner',
            roles: ['planner'],
            capabilities: ['linux'],
            workspaceIds: [workspace.id],
            maxConcurrent: 2,
          },
          tokens.contributor,
        );
        expect(plannerReg.status).toBe(200);
        const plannerSession = {
          sessionId: String(plannerReg.body.sessionId),
          generation: Number(plannerReg.body.generation),
        };

        const legacyReg = await coordinator.request(
          'host_register',
          {
            ...registerInput('legacy-worker-reg'),
            hostId: 'host-legacy',
            agentId: 'agent-legacy',
            bootId: 'boot-legacy',
            roles: ['worker'],
            capabilities: ['linux', synthCap],
            workspaceIds: ['ws-b'],
            maxConcurrent: 1,
          },
          tokens.other,
        );
        expect(legacyReg.status).toBe(200);
        const legacySession = {
          sessionId: String(legacyReg.body.sessionId),
          generation: Number(legacyReg.body.generation),
        };

        // Probe & register runner-a (passing B2 probe) and runner-b (denied B2 probe).
        h.clock.advanceMs(1_000);
        await runnerA.step();
        await runnerB.step();
        expect(executorCalls).toEqual([]);

        const { sessionId: sessionAId, generation: sessionAGen } = getSession(runnerA);
        const { sessionId: sessionBId, generation: sessionBGen } = getSession(runnerB);

        expect(
          coordinator.store.getSharedSession(tenant, sessionAId)?.readiness?.map((o) => o.checkId),
        ).toEqual([workCheckId]);
        expect(coordinator.store.getSharedSession(tenant, sessionBId)?.readiness ?? []).toEqual([]);

        // HTTP/MCP parity for heartbeat rejection without mutating runner-a readiness.
        const hbBadHttp = await coordinator.request(
          'heartbeat',
          {
            ...envelope('bad-hb-http'),
            scopeId: 'scope',
            sessionId: sessionAId,
            generation: sessionAGen,
            activity: 'parity',
            readiness: [crossScopeOffer],
          },
          tokens.contributor,
        );
        const hbBadMcp = await mcpResult(mcpA, 'heartbeat', {
          ...envelope('bad-hb-mcp'),
          scopeId: 'scope',
          sessionId: sessionAId,
          generation: sessionAGen,
          activity: 'parity',
          readiness: [crossScopeOffer],
        });
        expect(hbBadHttp.status).toBe(403);
        expect(hbBadMcp.isError).toBe(true);
        expect(hbBadMcp.body.code).toBe(hbBadHttp.body.code);
        expect(
          coordinator.store.getSharedSession(tenant, sessionAId)?.readiness?.map((o) => o.checkId),
        ).toEqual([workCheckId]);

        // Admit run with qa-gate label -> pins effective policy read from repo checkout.
        h.parent.labels = [{ name: 'crew' }, { name: 'qa-gate' }];
        h.parent.title = 'Combined B1-B4 run';
        h.parent.body = 'Verify end-to-end readiness and placement.';
        const admitRes = await coordinator.request(
          'admit',
          {
            ...envelope('combined-admit'),
            scopeId: 'scope',
            parentIssueId: '30',
            parentIssueNumber: 1,
          },
          tokens.operator,
        );
        expect(admitRes.status).toBe(200);
        const runId = String(admitRes.body.runId);

        const admittedRun = coordinator.store.getSharedRun(tenant, runId)!;
        const pinnedPolicy = admittedRun.effectiveVerificationPolicy;
        expect(pinnedPolicy).toBeDefined();
        expect(pinnedPolicy!.policyVersion).toBe('combined-v1');
        expect(pinnedPolicy!.policyDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(pinnedPolicy!.stageChecks.qa).toEqual([qaCheckId]);
        expect(pinnedPolicy!.stageChecks.work).not.toContain(qaCheckId);
        expect(pinnedPolicy!.stageChecks.review).not.toContain(qaCheckId);

        // Post-admission edit of .postbox/crew.yaml cannot weaken mandatory gates.
        writeFileSync(
          crewYamlPath,
          yaml({ placement: { policyVersion: 'weakened-v2', checks: {}, rules: [] } }),
        );
        expect(coordinator.store.getSharedRun(tenant, runId)!.effectiveVerificationPolicy).toEqual(
          pinnedPolicy,
        );

        // Actual paths can only add requirements; QA-only check does not leak to worker stage.
        const workerChecksForCritical = deriveStageChecksWithActualPaths()(pinnedPolicy, {
          issueLabels: ['qa-gate'],
          plannedPaths: ['src/app.ts'],
          actualPaths: ['src/critical/core.ts'],
          currentChecks: [workCheckId],
          stage: 'work',
        });
        expect(workerChecksForCritical).toContain(workCheckId);
        expect(workerChecksForCritical).toContain(pathCheckId);
        expect(workerChecksForCritical).not.toContain(qaCheckId);

        // Readiness is NOT passing evidence: path-gated checks lacking C2 authority stay gated.
        expect(hasUnverifiablePathChecks()(pinnedPolicy, 'work')).toBe(true);

        // Plan a gated task (t-gated -> src/gated/feature.ts), an unrelated plain task (t-plain -> docs/readme.md), and integration.
        const plannerInbox = await coordinator.request(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'plan-inbox',
            scopeId: 'scope',
            ...plannerSession,
            role: 'planner',
            limit: 20,
            waitMs: 0,
          },
          tokens.contributor,
        );
        const planInv = (plannerInbox.body.deliveries as Delivery[]).find(
          (d) => d.kind === 'planning_request' && d.runId === runId,
        )!;
        expect(planInv).toBeDefined();

        const planClaim = await coordinator.request(
          'claim',
          {
            ...envelope('combined-plan-claim'),
            runId,
            ...plannerSession,
            kind: 'planning',
            processInstanceId: 'proc-combined-plan',
            invitationMessageId: planInv.messageId,
            expectedPlanningAttempt: planInv.planningAttempt,
            designReviewReceiptId: 'design',
          },
          tokens.contributor,
        );
        expect(planClaim.status).toBe(200);
        const statusBeforePlan = await coordinator.request(
          'status',
          { contractVersion: '1.0', correlationId: 'status', runId },
          tokens.operator,
        );
        const design = planClaim.body.designAuthorization as Rec;
        const planRes = await coordinator.request(
          'plan',
          {
            ...envelope('combined-plan'),
            runId,
            ...plannerSession,
            assignmentId: planClaim.body.assignmentId,
            token: planClaim.body.token,
            processInstanceId: planClaim.body.processInstanceId,
            planningAttempt: planClaim.body.planningAttempt,
            expectedRevision: statusBeforePlan.body.revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: [
              {
                key: 't-gated',
                title: 'Gated work',
                description: 'Edit `src/gated/feature.ts`.',
                dependsOn: [],
                substantial: true,
                integration: false,
                role: 'worker',
                capabilities: [synthCap],
                reviewCapabilities: [],
              },
              {
                key: 't-plain',
                title: 'Plain docs work',
                description: 'Edit `docs/readme.md`.',
                dependsOn: [],
                substantial: true,
                integration: false,
                role: 'worker',
                capabilities: ['linux'],
                reviewCapabilities: [],
              },
              {
                key: 'integration',
                title: 'Integration',
                description: 'Integrate work.',
                dependsOn: ['t-gated', 't-plain'],
                substantial: true,
                integration: true,
                role: 'worker',
                capabilities: ['linux'],
                reviewCapabilities: [],
              },
            ],
          },
          tokens.contributor,
        );
        expect(planRes.status).toBe(200);

        const plannedTasks = (planRes.body.tasks as Rec[]) ?? [];
        const gatedTask = plannedTasks.find((t) => t.key === 't-gated')!;
        const plainTask = plannedTasks.find((t) => t.key === 't-plain')!;
        const gatedTaskId = String(gatedTask.taskId);
        const plainTaskId = String(plainTask.taskId);
        expect(gatedTask.workChecks).toEqual([workCheckId]);
        expect(plainTask.workChecks ?? []).toEqual([]);

        // Real post-edit change_amend preserves pinned repo rules and adds pathCheckId for src/critical/**.
        const changeReq = await coordinator.request(
          'change_request',
          {
            ...envelope('combined-cr'),
            runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Add critical path prerequisite after crew.yaml edit',
              affectedTaskIds: [String(plannedTasks.find((t) => t.key === 'integration')!.taskId)],
              evidenceDigest: digest('combined-cr'),
            },
          },
          tokens.operator,
        );
        expect(changeReq.status).toBe(200);
        const statusBeforeAmend = await coordinator.request(
          'status',
          { contractVersion: '1.0', correlationId: 'status-amend', runId },
          tokens.operator,
        );
        const amendRes = await coordinator.request(
          'change_amend',
          {
            ...envelope('combined-amend'),
            runId,
            ...plannerSession,
            assignmentId: planClaim.body.assignmentId,
            token: planClaim.body.token,
            processInstanceId: planClaim.body.processInstanceId,
            planningAttempt: planClaim.body.planningAttempt,
            expectedRevision: statusBeforeAmend.body.revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            changeRequestId: String(changeReq.body.requestId),
            newTasks: [
              {
                key: 't-prereq',
                title: 'Critical prereq',
                description: 'Edit `src/critical/core.ts`.',
                dependsOn: [],
                substantial: true,
                integration: false,
                role: 'worker',
                capabilities: [synthCap],
                reviewCapabilities: [],
              },
            ],
            addDependencies: [
              {
                taskId: String(plannedTasks.find((t) => t.key === 'integration')!.taskId),
                dependsOn: ['t-prereq'],
              },
            ],
          },
          tokens.contributor,
        );
        expect(amendRes.status).toBe(200);
        expect(amendRes.body.effectiveVerificationPolicy).toEqual(pinnedPolicy);
        const prereqTask = ((amendRes.body.tasks as Rec[]) ?? []).find(
          (t) => t.key === 't-prereq',
        )!;
        expect(prereqTask.workChecks).toEqual([pathCheckId]);

        // Legacy (unnegotiated) CANNOT see t-gated, t-prereq, or even t-plain when dev path rules apply before actual diff.
        const legacyInbox = await coordinator.request(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'legacy-inbox',
            scopeId: 'scope',
            ...legacySession,
            role: 'worker',
            limit: 20,
            waitMs: 0,
          },
          tokens.other,
        );
        const legacyDeliveries = (legacyInbox.body.deliveries as Delivery[]).filter(
          (d) => d.runId === runId,
        );
        expect(legacyDeliveries.some((d) => d.taskId === gatedTaskId)).toBe(false);
        expect(legacyDeliveries.some((d) => d.taskId === String(prereqTask.taskId))).toBe(false);
        expect(legacyDeliveries.some((d) => d.taskId === plainTaskId)).toBe(false);

        // runner-b (negotiated, unready) CANNOT see t-gated or t-prereq, CAN see and claim t-plain.
        const runnerBInbox = await coordinator.request(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'b-inbox',
            scopeId: 'scope',
            sessionId: sessionBId,
            generation: sessionBGen,
            role: 'worker',
            limit: 20,
            waitMs: 0,
          },
          tokens.other,
        );
        const bDeliveries = (runnerBInbox.body.deliveries as Delivery[]).filter(
          (d) => d.runId === runId,
        );
        expect(bDeliveries.some((d) => d.taskId === gatedTaskId)).toBe(false);
        expect(bDeliveries.some((d) => d.taskId === String(prereqTask.taskId))).toBe(false);
        const bPlainInv = bDeliveries.find((d) => d.taskId === plainTaskId)!;
        expect(bPlainInv).toBeDefined();

        // Direct claim by unnegotiated legacy session using runner-b's t-plain invitation fails closed (403, zero attempt burn).
        const legacyPlainDenied = await coordinator.request(
          'claim',
          {
            ...envelope('legacy-claim-plain-denied'),
            runId,
            ...legacySession,
            kind: 'work',
            taskId: plainTaskId,
            expectedAttempt: bPlainInv.attempt,
            invitationMessageId: bPlainInv.messageId,
            processInstanceId: 'proc-legacy-plain-denied',
          },
          tokens.other,
        );
        expect(legacyPlainDenied.status).toBe(403);
        expect(coordinator.store.getTask(tenant, plainTaskId)!.attempt).toBe(0);

        const bPlainClaim = await coordinator.request(
          'claim',
          {
            ...envelope('b-claim-plain'),
            runId,
            sessionId: sessionBId,
            generation: sessionBGen,
            kind: 'work',
            taskId: plainTaskId,
            expectedAttempt: bPlainInv.attempt,
            invitationMessageId: bPlainInv.messageId,
            processInstanceId: 'proc-b-plain',
          },
          tokens.other,
        );
        expect(bPlainClaim.status).toBe(200);

        // runner-a (healthy ready offer for workCheckId) sees t-gated (without needing pathCheckId!).
        const runnerAInbox = await coordinator.request(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'a-inbox',
            scopeId: 'scope',
            sessionId: sessionAId,
            generation: sessionAGen,
            role: 'worker',
            limit: 20,
            waitMs: 0,
          },
          tokens.contributor,
        );
        const gatedInv = (runnerAInbox.body.deliveries as Delivery[]).find(
          (d) => d.runId === runId && d.taskId === gatedTaskId,
        )!;
        expect(gatedInv).toBeDefined();

        // Direct claim attempt by runner-b against gated invitation is rejected cleanly without burning attempt.
        const bDeniedClaim = await coordinator.request(
          'claim',
          {
            ...envelope('b-claim-gated'),
            runId,
            sessionId: sessionBId,
            generation: sessionBGen,
            kind: 'work',
            taskId: gatedTaskId,
            expectedAttempt: gatedInv.attempt,
            invitationMessageId: gatedInv.messageId,
            processInstanceId: 'proc-b-denied',
          },
          tokens.other,
        );
        expect(bDeniedClaim.status).toBe(403);
        expect(coordinator.store.getTask(tenant, gatedTaskId)!.attempt).toBe(0);

        // Withdraw readiness on runner-a via failing probe (with raw secret canary) -> visible wait, zero attempt burn.
        runnerAHealthy = false;
        h.clock.advanceMs(15_000);
        await runnerA.step();
        await runnerA.settle();
        await runnerA.step();

        expect(coordinator.store.getSharedSession(tenant, sessionAId)?.readiness ?? []).toEqual([]);
        expect(coordinator.store.getTask(tenant, gatedTaskId)!.attempt).toBe(0);
        const waits = coordinator.services.shared!.verificationReadinessWaits(
          coordinator.store.getSharedRun(tenant, runId)!,
          coordinator.store.getSharedScope(tenant, 'scope')!,
        );
        expect(
          waits.some((w) => w.taskId === gatedTaskId && w.missingChecks.includes(workCheckId)),
        ).toBe(true);

        // Secret canary must never leak into runner events or coordinator store.
        expect(JSON.stringify(runnerA.events)).not.toContain(SECRET_CANARY);
        expect(JSON.stringify(runnerB.events)).not.toContain(SECRET_CANARY);
        expect(
          JSON.stringify(coordinator.store.getSharedSession(tenant, sessionAId)),
        ).not.toContain(SECRET_CANARY);
        expect(
          JSON.stringify(coordinator.store.getSharedSession(tenant, sessionBId)),
        ).not.toContain(SECRET_CANARY);

        // SQLite restart/reopen creates a NEW app/service/store backing BOTH waits and recovery.
        if (kind === 'sqlite') {
          const reopened = await coordinator.reopen();
          proxy.setUpstream(reopened.baseUrl);
          const persistedRun = reopened.store.getSharedRun(tenant, runId)!;
          expect(persistedRun.effectiveVerificationPolicy).toEqual(pinnedPolicy);
          expect(reopened.store.getSharedSession(tenant, sessionAId)?.readiness ?? []).toEqual([]);
          expect(reopened.store.getTask(tenant, gatedTaskId)!.attempt).toBe(0);
          expect(reopened.store.getSharedScope(tenant, 'scope')?.verificationPolicy).toBeDefined();
          const reopenedWaits = reopened.services.shared!.verificationReadinessWaits(
            persistedRun,
            reopened.store.getSharedScope(tenant, 'scope')!,
          );
          expect(
            reopenedWaits.some(
              (w) => w.taskId === gatedTaskId && w.missingChecks.includes(workCheckId),
            ),
          ).toBe(true);
        }

        // Start a REAL pending long-poll (waitMs: 5_000) BEFORE healthy recovery heartbeat.
        let wakeResolved = false;
        const wakePromise = coordinator
          .request(
            'inbox',
            {
              contractVersion: '1.0',
              correlationId: 'a-long-poll-wake',
              scopeId: 'scope',
              sessionId: sessionAId,
              generation: sessionAGen,
              role: 'worker',
              limit: 20,
              waitMs: 5_000,
            },
            tokens.contributor,
          )
          .then((res) => {
            wakeResolved = true;
            return res;
          });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(wakeResolved).toBe(false);

        // Hold only runner-a's own inbox call briefly so we observe our pending long-poll wake first,
        // then release it so runner-a automatically claims t-gated with NO manual claim fallback.
        const inboxPause = proxy.pauseNext(
          paths.inbox!,
          (body) => body.sessionId === sessionAId && body.role === 'worker',
        );
        runnerAHealthy = true;
        h.clock.advanceMs(15_000);
        const wakeStartMs = Date.now();
        const recoveryStepPromise = runnerA.step();
        let wakeRes: { status: number; body: Rec };
        try {
          wakeRes = await wakePromise;
        } finally {
          inboxPause.release();
        }
        const wakeElapsedMs = Date.now() - wakeStartMs;
        expect(wakeRes.status).toBe(200);
        expect(wakeElapsedMs).toBeLessThan(3_000);
        const wakeDeliveries = (wakeRes.body.deliveries as Delivery[]) ?? [];
        expect(
          wakeDeliveries.some(
            (d) => d.kind === 'work_available' && d.runId === runId && d.taskId === gatedTaskId,
          ),
        ).toBe(true);

        await recoveryStepPromise;
        // Do not call runnerA.settle() here: noopProvider keeps running (setInterval 60s) until finally stop() cancels then settles.

        expect(
          coordinator.store.getSharedSession(tenant, sessionAId)?.readiness?.map((o) => o.checkId),
        ).toEqual([workCheckId]);
        const postRecoveryWaits = coordinator.services.shared!.verificationReadinessWaits(
          coordinator.store.getSharedRun(tenant, runId)!,
          coordinator.store.getSharedScope(tenant, 'scope')!,
        );
        expect(postRecoveryWaits.some((w) => w.taskId === gatedTaskId)).toBe(false);
        expect(
          postRecoveryWaits.some(
            (w) => w.taskId === String(prereqTask.taskId) && w.missingChecks.includes(pathCheckId),
          ),
        ).toBe(true);

        // Genuine automatic eligibility: runner-a claimed t-gated itself without manual fallback.
        const recoveredTask = coordinator.store.getTask(tenant, gatedTaskId)!;
        expect(recoveredTask.state).toBe('claimed');
        expect(recoveredTask.attempt).toBe(0);
        const assignments =
          coordinator.store.getSharedRun(tenant, runId)?.coordination?.assignments ?? [];
        expect(
          assignments.some(
            (a) => a.taskId === gatedTaskId && a.sessionId === sessionAId && a.kind === 'work',
          ),
        ).toBe(true);
        expect(executorCalls).toEqual([]);
      } finally {
        await runnerA.stop();
        await runnerB.stop();
        await proxy.close();
        await coordinator.close();
        await h.close();
      }
    });

    describe.skipIf(!REAL_SANDBOX_AVAILABLE)('real Linux systemd/bwrap QA acceptance', () => {
      it('runs real Linux systemd/bwrap QA acceptance flow: repo-only src/** QA rule, post-edit amend, independent dev/review without QA readiness, peer rejection, SQLite reopen, pending qa_available wake, auto QA claim, and QA_PASS gate', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-b1-b4-qa-runtime-')));
        const scratchBase = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-b1-b4-qa-scratch-')));
        tempRoots.push(root, scratchBase);

        const repoCheckout = join(root, 'repo-checkout');
        const crewYamlPath = join(repoCheckout, '.postbox', 'crew.yaml');
        mkdirSync(join(repoCheckout, '.postbox'), { recursive: true });

        const stateFileA = join(root, 'qa-probe-state-a.txt');
        const scriptA = join(root, 'qa-probe-a.mjs');
        const scriptB = join(root, 'qa-probe-b.mjs');
        writeFileSync(stateFileA, 'fail', 'utf8');
        chmodSync(stateFileA, 0o600);
        writeFileSync(
          scriptA,
          [
            "import { createHash } from 'node:crypto';",
            "import { readFileSync } from 'node:fs';",
            "const state = readFileSync(process.argv[2], 'utf8').trim();",
            "if (state !== 'ok') {",
            `  process.stdout.write(${JSON.stringify(`qa-probe-unready: ${SECRET_CANARY}`)});`,
            '  process.exit(1);',
            '}',
            "const stdin = JSON.parse(readFileSync(0, 'utf8'));",
            "const digest = createHash('sha256').update(JSON.stringify(stdin.inputs)).digest('hex');",
            'process.stdout.write(JSON.stringify({ ready: true, evidenceDigest: digest }));',
          ].join('\n'),
          'utf8',
        );
        chmodSync(scriptA, 0o600);
        writeFileSync(
          scriptB,
          [
            `process.stdout.write(${JSON.stringify(`peer-probe-denied: ${SECRET_CANARY}`)});`,
            'process.exit(1);',
          ].join('\n'),
          'utf8',
        );
        chmodSync(scriptB, 0o600);

        const qaCheckId = 'synth.qa-smoke-v9';
        const qaCap = 'synth-qa';
        const realBounds = {
          timeoutMs: 5_000,
          memoryMb: 256,
          cpus: 1,
          pidsLimit: 64,
          maxOutputBytes: 4_096,
        };

        const registryA: ApprovedProbeHandlerRegistry = {
          probes: {
            'probe.synth-qa': {
              executablePath: process.execPath,
              args: [scriptA, stateFileA],
              readOnlyFiles: [scriptA, stateFileA],
            },
          },
          executors: new Set(['exec.synth-qa']),
          sandboxBoundaries: {
            [SANDBOX_ID]: createLinuxCgroupBwrapBoundary(SANDBOX_ID),
          },
        };
        const registryB: ApprovedProbeHandlerRegistry = {
          probes: {
            'probe.synth-qa': {
              executablePath: process.execPath,
              args: [scriptB],
              readOnlyFiles: [scriptB],
            },
          },
          executors: new Set(['exec.synth-qa']),
          sandboxBoundaries: {
            [SANDBOX_ID]: createLinuxCgroupBwrapBoundary(SANDBOX_ID),
          },
        };

        const qaManifestA = buildManifest(
          {
            checkId: qaCheckId,
            probeRef: 'probe.synth-qa',
            executorRef: 'exec.synth-qa',
            requiredCapabilities: [qaCap],
            inputs: { suite: 'qa-smoke-v9', strict: true },
            resourceBounds: realBounds,
          },
          registryA,
        );
        const qaManifestB = buildManifest(
          {
            checkId: qaCheckId,
            probeRef: 'probe.synth-qa',
            executorRef: 'exec.synth-qa',
            requiredCapabilities: [qaCap],
            inputs: { suite: 'qa-smoke-v9', strict: true },
            resourceBounds: realBounds,
          },
          registryB,
        );
        expect(qaManifestB.profileDigest).toBe(qaManifestA.profileDigest);

        // Repo-only QA path rule (NOT duplicated in scope_put.verificationPolicy.rules).
        writeFileSync(
          crewYamlPath,
          yaml({
            placement: {
              policyVersion: 'qa-combined-v1',
              checks: { [qaCheckId]: pinForManifest(qaManifestA) },
              rules: [
                {
                  id: 'repo-only-qa-src',
                  match: { paths: ['src/**'], roles: ['qa'] },
                  requireChecks: [qaCheckId],
                },
              ],
            },
          }),
        );
        process.env.POSTBOX_SHARED_REPO_PATHS = `owner/repo=${repoCheckout}`;

        const baseSha = '1'.repeat(40);
        const intSha = 'c'.repeat(40);
        const treeSha = 'd'.repeat(40);
        const h = await githubHarness(kind);
        Object.assign(h.shared, { artifactOrigins: [ARTIFACT_ORIGIN] });
        const extendedGithub: SharedGitHubExtendedApi = {
          async getIntegrationRevision() {
            return { headSha: intSha, treeSha };
          },
          async listPullRequests() {
            return [];
          },
          async upsertPullRequest() {
            throw new Error('must not open delivery PR before QA_PASS');
          },
        };
        Object.assign(h.services.config.shared!.github!, extendedGithub);
        const prevNow = h.clock.now.bind(h.clock);
        h.clock.now = () => new Date();

        const coordinator = createReopenableCoordinator(h, kind);
        const proxy = await createDynamicProxy(coordinator.baseUrl);
        const wsQaA = join(root, 'ws-qa-a');
        const wsQaB = join(root, 'ws-qa-b');
        await initWorkspaceRepo(wsQaA);
        await initWorkspaceRepo(wsQaB);

        const credA = join(root, 'cred-qa-a');
        const credB = join(root, 'cred-qa-b');
        const noopProvider = join(root, 'noop-qa-provider.mjs');
        // Both QA runners run under user-b (independent from user-a who authors the work).
        await writeFile(credA, tokens.other, { mode: 0o600 });
        await writeFile(credB, tokens.other, { mode: 0o600 });
        await writeFile(noopProvider, 'setInterval(() => {}, 60_000);\n', 'utf8');

        const ttlMs = 6_000;
        const runnerA = new SharedRunner(
          {
            coordinatorUrl: proxy.url,
            credentialFile: credA,
            scopeId: 'scope',
            hostId: 'host-qa-a',
            agentId: 'agent-qa-a',
            capabilities: ['linux', qaCap],
            maxConcurrent: 1,
            artifactOrigins: [],
            workspaces: [{ id: 'ws-qa-a', root: wsQaA, repositoryId: '20', isolation: 'isolated' }],
            profiles: [
              {
                role: 'qa',
                provider: 'fake',
                transport: 'cli',
                executable: process.execPath,
                args: [noopProvider],
                allowedEnvKeys: [],
              },
            ],
          },
          {
            verificationReadiness: {
              catalog: new Map([[qaCheckId, qaManifestA]]),
              registry: registryA,
              ttlMs,
              scratchBaseDir: scratchBase,
            },
          },
        );
        const runnerB = new SharedRunner(
          {
            coordinatorUrl: proxy.url,
            credentialFile: credB,
            scopeId: 'scope',
            hostId: 'host-qa-b',
            agentId: 'agent-qa-b',
            capabilities: ['linux', qaCap],
            maxConcurrent: 1,
            artifactOrigins: [],
            workspaces: [{ id: 'ws-qa-b', root: wsQaB, repositoryId: '20', isolation: 'isolated' }],
            profiles: [
              {
                role: 'qa',
                provider: 'fake',
                transport: 'cli',
                executable: process.execPath,
                args: [noopProvider],
                allowedEnvKeys: [],
              },
            ],
          },
          {
            verificationReadiness: {
              catalog: new Map([[qaCheckId, qaManifestB]]),
              registry: registryB,
              ttlMs,
              scratchBaseDir: scratchBase,
            },
          },
        );

        try {
          const [contributor, other] = [h.shared.credentials[1]!, h.shared.credentials[2]!];
          contributor.roles = ['planner', 'worker', 'reviewer', 'qa'];
          contributor.capabilities = ['linux', qaCap];
          contributor.maxConcurrent = 6;
          other.roles = ['worker', 'reviewer', 'qa'];
          other.capabilities = ['linux', qaCap];
          other.maxConcurrent = 8;
          other.workspaces.push(
            { id: 'ws-qa-a', repositoryId: '20', isolation: 'isolated' },
            { id: 'ws-qa-b', repositoryId: '20', isolation: 'isolated' },
          );

          // Scope holds trusted approval pin ONLY; repo-only rule must come from checkout.
          expect(
            (
              await coordinator.request(
                'scope_put',
                {
                  ...scopeInput('qa-scope'),
                  eligibleLabel: 'crew',
                  allowedPoolIds: ['pool-a', 'pool-b'],
                  plannerPoolIds: ['pool-a'],
                  requiredChecks: ['test'],
                  qaStage: 'required',
                  maxConcurrent: 4,
                  verificationPolicy: {
                    policyVersion: 'qa-combined-v1',
                    checks: { [qaCheckId]: pinForManifest(qaManifestA) },
                    rules: [],
                  },
                },
                tokens.operator,
              )
            ).status,
          ).toBe(200);

          expect(
            (
              await coordinator.request(
                'grant_put',
                {
                  ...grantInput('qa-grant-a'),
                  roles: ['planner', 'worker', 'reviewer', 'qa'],
                  capabilities: ['linux', qaCap],
                  workspaces: [workspace],
                  maxConcurrent: 6,
                },
                tokens.contributor,
              )
            ).status,
          ).toBe(200);
          expect(
            (
              await coordinator.request(
                'grant_put',
                {
                  ...grantInput('qa-grant-b'),
                  poolId: 'pool-b',
                  roles: ['worker', 'reviewer', 'qa'],
                  capabilities: ['linux', qaCap],
                  workspaces: [
                    { ...workspace, id: 'workspace-b' },
                    { id: 'ws-qa-a', repositoryId: '20', isolation: 'isolated' },
                    { id: 'ws-qa-b', repositoryId: '20', isolation: 'isolated' },
                  ],
                  maxConcurrent: 8,
                },
                tokens.other,
              )
            ).status,
          ).toBe(200);

          const regRole = async (
            reqId: string,
            hostId: string,
            agentId: string,
            bootId: string,
            roles: string[],
            token: string,
            wsId: string,
          ) => {
            const res = await coordinator.request(
              'host_register',
              {
                ...registerInput(reqId),
                hostId,
                agentId,
                bootId,
                roles,
                capabilities: ['linux'],
                workspaceIds: [wsId],
                maxConcurrent: 2,
              },
              token,
            );
            expect(res.status, reqId).toBe(200);
            return {
              sessionId: String(res.body.sessionId),
              generation: Number(res.body.generation),
            };
          };

          const planner = await regRole(
            'qa-planner',
            'host-qa-planner',
            'agent-qa-planner',
            'boot-qa-planner',
            ['planner'],
            tokens.contributor,
            workspace.id,
          );
          const workerA = await regRole(
            'qa-worker-a',
            'host-qa-worker-a',
            'agent-qa-worker-a',
            'boot-qa-worker-a',
            ['worker'],
            tokens.contributor,
            workspace.id,
          );
          const reviewerB = await regRole(
            'qa-reviewer-b',
            'host-qa-reviewer-b',
            'agent-qa-reviewer-b',
            'boot-qa-reviewer-b',
            ['reviewer'],
            tokens.other,
            'workspace-b',
          );

          // Step both real systemd/bwrap QA runners while unready (stateFileA = 'fail').
          await runnerA.step();
          await runnerA.settle();
          await runnerB.step();
          await runnerB.settle();

          const { sessionId: qaSessionAId, generation: qaSessionAGen } = getSession(runnerA);
          const { sessionId: qaSessionBId, generation: qaSessionBGen } = getSession(runnerB);
          expect(coordinator.store.getSharedSession(tenant, qaSessionAId)?.readiness ?? []).toEqual(
            [],
          );
          expect(coordinator.store.getSharedSession(tenant, qaSessionBId)?.readiness ?? []).toEqual(
            [],
          );

          // Admit run WITHOUT any QA label — only repo-only src/** path rule triggers qaCheckId.
          h.parent.labels = [{ name: 'crew' }];
          h.parent.title = 'Real-runtime QA combined run';
          h.parent.body = 'Verify repo-only QA rule and real Linux bwrap probes.';
          const admitRes = await coordinator.request(
            'admit',
            {
              ...envelope('qa-combined-admit'),
              scopeId: 'scope',
              parentIssueId: '30',
              parentIssueNumber: 1,
            },
            tokens.operator,
          );
          expect(admitRes.status).toBe(200);
          const runId = String(admitRes.body.runId);

          const planInbox = await coordinator.request(
            'inbox',
            {
              contractVersion: '1.0',
              correlationId: 'qa-plan-inbox',
              scopeId: 'scope',
              ...planner,
              role: 'planner',
              limit: 20,
              waitMs: 0,
            },
            tokens.contributor,
          );
          const planInv = (planInbox.body.deliveries as Delivery[]).find(
            (d) => d.kind === 'planning_request' && d.runId === runId,
          )!;
          expect(planInv).toBeDefined();
          const planClaim = await coordinator.request(
            'claim',
            {
              ...envelope('qa-plan-claim'),
              runId,
              ...planner,
              kind: 'planning',
              processInstanceId: 'proc-qa-plan',
              invitationMessageId: planInv.messageId,
              expectedPlanningAttempt: planInv.planningAttempt,
              designReviewReceiptId: 'design',
            },
            tokens.contributor,
          );
          expect(planClaim.status).toBe(200);
          const design = planClaim.body.designAuthorization as Rec;
          const statusBeforePlan = await coordinator.request(
            'status',
            { contractVersion: '1.0', correlationId: 'qa-st-plan', runId },
            tokens.operator,
          );
          const planRes = await coordinator.request(
            'plan',
            {
              ...envelope('qa-plan'),
              runId,
              ...planner,
              assignmentId: planClaim.body.assignmentId,
              token: planClaim.body.token,
              processInstanceId: planClaim.body.processInstanceId,
              planningAttempt: planClaim.body.planningAttempt,
              expectedRevision: statusBeforePlan.body.revision,
              designManifestDigest: design.manifestDigest,
              designReviewReceiptId: design.receiptId,
              expectedDesignRegistryRevision: design.registryRevision,
              tasks: [
                {
                  key: 't-plain',
                  title: 'Feature implementation',
                  description: 'Edit `src/feature.ts`.',
                  dependsOn: [],
                  substantial: true,
                  integration: false,
                  role: 'worker',
                  capabilities: ['linux'],
                  reviewCapabilities: [],
                },
                {
                  key: 'integration',
                  title: 'Integration',
                  description: 'Integrate feature.',
                  dependsOn: ['t-plain'],
                  substantial: true,
                  integration: true,
                  role: 'worker',
                  capabilities: ['linux'],
                  reviewCapabilities: [],
                },
              ],
            },
            tokens.contributor,
          );
          expect(planRes.status).toBe(200);

          const runAfterPlan = coordinator.store.getSharedRun(tenant, runId)!;
          const pinnedPolicy = runAfterPlan.effectiveVerificationPolicy!;
          expect(pinnedPolicy.stageChecks).toEqual({
            work: [],
            review: [],
            qa: [],
          });
          expect(runAfterPlan.qaChecks).toEqual([qaCheckId]);
          const plainPlannedTask = ((planRes.body.tasks as Rec[]) ?? []).find(
            (t) => t.key === 't-plain',
          )!;
          expect(plainPlannedTask.workChecks ?? []).toEqual([]);
          expect(plainPlannedTask.reviewChecks ?? []).toEqual([]);

          // Weaken .postbox/crew.yaml, then submit real change_amend adding t-qa-prereq touching src/extra.ts.
          writeFileSync(
            crewYamlPath,
            yaml({ placement: { policyVersion: 'weakened-qa', checks: {}, rules: [] } }),
          );
          const plannedTasks = (planRes.body.tasks as Rec[]) ?? [];
          const plainTaskId = String(plannedTasks.find((t) => t.key === 't-plain')!.taskId);
          const intTaskId = String(plannedTasks.find((t) => t.key === 'integration')!.taskId);
          const cr = await coordinator.request(
            'change_request',
            {
              ...envelope('qa-cr'),
              runId,
              blocker: {
                classification: 'in_scope_prerequisite',
                reason: 'Add prerequisite after crew.yaml edit',
                affectedTaskIds: [intTaskId],
                evidenceDigest: digest('qa-cr'),
              },
            },
            tokens.operator,
          );
          expect(cr.status).toBe(200);
          const stAmend = await coordinator.request(
            'status',
            { contractVersion: '1.0', correlationId: 'qa-st-amend', runId },
            tokens.operator,
          );
          const amended = await coordinator.request(
            'change_amend',
            {
              ...envelope('qa-amend'),
              runId,
              ...planner,
              assignmentId: planClaim.body.assignmentId,
              token: planClaim.body.token,
              processInstanceId: planClaim.body.processInstanceId,
              planningAttempt: planClaim.body.planningAttempt,
              expectedRevision: stAmend.body.revision,
              designManifestDigest: design.manifestDigest,
              designReviewReceiptId: design.receiptId,
              expectedDesignRegistryRevision: design.registryRevision,
              changeRequestId: String(cr.body.requestId),
              newTasks: [
                {
                  key: 't-qa-prereq',
                  title: 'Extra src change',
                  description: 'Edit `src/extra.ts`.',
                  dependsOn: [],
                  substantial: true,
                  integration: false,
                  role: 'worker',
                  capabilities: ['linux'],
                  reviewCapabilities: [],
                },
              ],
              addDependencies: [{ taskId: intTaskId, dependsOn: ['t-qa-prereq'] }],
            },
            tokens.contributor,
          );
          expect(amended.status).toBe(200);
          expect(amended.body.effectiveVerificationPolicy).toEqual(pinnedPolicy);
          expect(coordinator.store.getSharedRun(tenant, runId)!.qaChecks).toEqual([qaCheckId]);
          const prereqTaskId = String(
            ((amended.body.tasks as Rec[]) ?? []).find((t) => t.key === 't-qa-prereq')!.taskId,
          );

          // Ordinary independent dev (user-a) + review SHIP (user-b) proceed with ZERO ready QA hosts.
          const reviewedShas = new Map<string, string>();
          const completeWorkAndReview = async (taskId: string, label: string) => {
            const wInbox = await coordinator.request(
              'inbox',
              {
                contractVersion: '1.0',
                correlationId: `w-inbox-${label}`,
                scopeId: 'scope',
                ...workerA,
                role: 'worker',
                limit: 20,
                waitMs: 0,
              },
              tokens.contributor,
            );
            const wInv = (wInbox.body.deliveries as Delivery[]).find(
              (d) => d.kind === 'work_available' && d.runId === runId && d.taskId === taskId,
            )!;
            expect(wInv, `work inv ${label}`).toBeDefined();
            const wClaim = await coordinator.request(
              'claim',
              {
                ...envelope(`w-claim-${label}`),
                runId,
                ...workerA,
                kind: 'work',
                taskId,
                expectedAttempt: wInv.attempt,
                invitationMessageId: wInv.messageId,
                processInstanceId: `proc-w-${label}`,
              },
              tokens.contributor,
            );
            expect(wClaim.status, `work claim ${label}`).toBe(200);
            const outPayload = outcomePayload(label, runId, workerA, wClaim.body, taskId, ['test']);
            const outRes = await coordinator.request('outcome', outPayload, tokens.contributor);
            expect(outRes.status, `outcome ${label}`).toBe(200);
            expect(outRes.body.state).toBe('awaiting_review');

            const rInbox = await coordinator.request(
              'inbox',
              {
                contractVersion: '1.0',
                correlationId: `r-inbox-${label}`,
                scopeId: 'scope',
                ...reviewerB,
                role: 'reviewer',
                limit: 20,
                waitMs: 0,
              },
              tokens.other,
            );
            const rInv = (rInbox.body.deliveries as Delivery[]).find(
              (d) => d.kind === 'review_available' && d.runId === runId && d.taskId === taskId,
            )!;
            expect(rInv, `review inv ${label}`).toBeDefined();
            const rClaim = await coordinator.request(
              'claim',
              {
                ...envelope(`r-claim-${label}`),
                runId,
                ...reviewerB,
                kind: 'review',
                taskId,
                expectedAttempt: rInv.attempt,
                expectedSourceDigest: String(outPayload.sourceDigest),
                invitationMessageId: rInv.messageId,
                processInstanceId: `proc-r-${label}`,
              },
              tokens.other,
            );
            expect(rClaim.status, `review claim ${label}`).toBe(200);
            const revRes = await coordinator.request(
              'review',
              {
                ...envelope(`rev-${label}`),
                runId,
                ...reviewerB,
                processInstanceId: String(rClaim.body.processInstanceId),
                assignmentId: String(rClaim.body.assignmentId),
                token: String(rClaim.body.token),
                taskId,
                attempt: Number(rClaim.body.attempt),
                sourceDigest: outPayload.sourceDigest,
                evidenceDigest: digest(`rev-ev-${label}`),
                decision: 'SHIP',
                feedback: 'Independent review SHIP without QA readiness',
              },
              tokens.other,
            );
            expect(revRes.status, `review ${label}`).toBe(200);
            expect(revRes.body.state).toBe('accepted');
            reviewedShas.set(taskId, digest(`rev-sha:${label}`).slice(0, 40));
          };

          await completeWorkAndReview(plainTaskId, 'plain');
          await completeWorkAndReview(prereqTaskId, 'prereq');
          await completeWorkAndReview(intTaskId, 'int');

          // Seed only the synthetic 045 publication ledger rows (matching capability-routing-056.test.ts:626-657)
          // and drive the real post-SHIP in_qa transition + QA invitation through public reconcile.
          const pubNow = h.clock.now().toISOString();
          coordinator.store.transaction(() => {
            coordinator.store.upsertRunGitState({
              crewRunId: runId,
              tenantId: tenant,
              baseBranch: 'main',
              baseSha,
              integrationBranch: `postbox/run-${runId}`,
              integrationSha: intSha,
              updatedAt: pubNow,
            });
            for (const task of coordinator.store.listTasks(runId)) {
              coordinator.store.upsertTaskAttemptGit({
                crewRunId: runId,
                tenantId: tenant,
                taskId: task.id,
                attempt: task.attempt,
                baseSha,
                reviewedSha: reviewedShas.get(task.id) ?? null,
                integratedSha: intSha,
                rescueRef: null,
                updatedAt: pubNow,
              });
            }
          });
          const reconcileRes = await coordinator.request('reconcile', {
            ...envelope('qa-to-in-qa'),
            runId,
          });
          expect(reconcileRes.status).toBe(200);
          const qaRunAfterReconcile = coordinator.store.getSharedRun(tenant, runId)!;
          expect(qaRunAfterReconcile.stage).toBe('in_qa');
          expect(qaRunAfterReconcile.qaState).toBe('in_qa');
          expect(qaRunAfterReconcile.qaAttempt).toBe(0);
          expect(qaRunAfterReconcile.reviewedIntegrationSha).toBe(intSha);
          expect(qaRunAfterReconcile.reviewedIntegrationTreeSha).toBe(treeSha);
          expect(qaRunAfterReconcile.effectiveVerificationPolicy).toEqual(pinnedPolicy);
          expect(qaRunAfterReconcile.qaChecks).toEqual([qaCheckId]);
          const qaInvitationMessageId = qaRunAfterReconcile.coordination!.invitations.find(
            (i) => i.kind === 'qa' && i.state === 'active',
          )!.messageId;
          expect(qaInvitationMessageId).toBeTruthy();

          // Both unready QA runners are rejected cleanly without burning qaAttempt.
          for (const [label, sess, token] of [
            ['peer-b', { sessionId: qaSessionBId, generation: qaSessionBGen }, tokens.other],
            ['runner-a-fail', { sessionId: qaSessionAId, generation: qaSessionAGen }, tokens.other],
          ] as const) {
            const denied = await coordinator.request(
              'claim',
              {
                ...envelope(`qa-denied-${label}`),
                kind: 'qa',
                runId,
                expectedAttempt: 0,
                expectedIntegrationSha: intSha,
                ...sess,
                processInstanceId: `proc-qa-denied-${label}`,
                invitationMessageId: qaInvitationMessageId,
              },
              token,
            );
            expect(denied.status, label).toBe(403);
          }
          expect(coordinator.store.getSharedRun(tenant, runId)?.qaAttempt).toBe(0);
          const waitsBefore = coordinator.services.shared!.verificationReadinessWaits(
            coordinator.store.getSharedRun(tenant, runId)!,
            coordinator.store.getSharedScope(tenant, 'scope')!,
          );
          expect(
            waitsBefore.some((w) => w.stage === 'qa' && w.missingChecks.includes(qaCheckId)),
          ).toBe(true);

          // Real SQLite reopen backs waits, runner recovery, and QA claim on the NEW store/service/app.
          if (kind === 'sqlite') {
            const reopened = await coordinator.reopen();
            proxy.setUpstream(reopened.baseUrl);
            const reopenedRun = reopened.store.getSharedRun(tenant, runId)!;
            expect(reopenedRun.effectiveVerificationPolicy).toEqual(pinnedPolicy);
            expect(reopenedRun.qaAttempt).toBe(0);
            const reopenedWaits = reopened.services.shared!.verificationReadinessWaits(
              reopenedRun,
              reopened.store.getSharedScope(tenant, 'scope')!,
            );
            expect(
              reopenedWaits.some((w) => w.stage === 'qa' && w.missingChecks.includes(qaCheckId)),
            ).toBe(true);
          }

          // Wait past refreshIntervalMs (ttlMs / 2) so runnerA's next step launches a real re-probe.
          await new Promise((resolve) => setTimeout(resolve, Math.floor(ttlMs / 2) + 250));

          // Pending long-poll for qa_available started BEFORE recovery heartbeat.
          let qaWakeResolved = false;
          const qaWakePromise = coordinator
            .request(
              'inbox',
              {
                contractVersion: '1.0',
                correlationId: 'qa-long-poll-wake',
                scopeId: 'scope',
                sessionId: qaSessionAId,
                generation: qaSessionAGen,
                role: 'qa',
                limit: 20,
                waitMs: 15_000,
              },
              tokens.other,
            )
            .then((res) => {
              qaWakeResolved = true;
              return res;
            });
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(qaWakeResolved).toBe(false);

          // Flip stateFileA to 'ok' and run the REAL systemd-run/bwrap probe on runner-a.
          // Hold runner-a's inbox briefly on both the probe step and publish step so our pending
          // long-poll observes the prompt wake first, without ever deadlocking firstStep.
          writeFileSync(stateFileA, 'ok', 'utf8');
          const qaWakeStartMs = Date.now();
          let qaPublishStep: Promise<void> = Promise.resolve();
          // Hold runner-a's own inbox call briefly while the real systemd-run/bwrap probe completes
          // and publishes healthy readiness so our pending long-poll observes the prompt wake first.
          while (!qaWakeResolved && Date.now() - qaWakeStartMs < 8_000) {
            const qaInboxPause = proxy.pauseNext(
              paths.inbox!,
              (body) => body.sessionId === qaSessionAId && body.role === 'qa',
            );
            const stepPromise = runnerA.step();
            qaPublishStep = stepPromise;
            try {
              await Promise.race([qaInboxPause.hit, qaWakePromise, stepPromise]);
              if (
                coordinator.store
                  .getSharedSession(tenant, qaSessionAId)
                  ?.readiness?.some((o) => o.checkId === qaCheckId)
              ) {
                await qaWakePromise;
              }
            } finally {
              qaInboxPause.release();
            }
            await stepPromise;
            if (!qaWakeResolved) {
              await Promise.race([
                qaWakePromise,
                new Promise((resolve) => setTimeout(resolve, 50)),
              ]);
            }
          }
          const qaWakeRes = await qaWakePromise;
          const qaWakeElapsedMs = Date.now() - qaWakeStartMs;
          expect(qaWakeRes.status).toBe(200);
          expect(qaWakeElapsedMs).toBeLessThan(8_000);
          expect(
            ((qaWakeRes.body.deliveries as Delivery[]) ?? []).some(
              (d) => d.kind === 'qa_available' && d.runId === runId,
            ),
          ).toBe(true);

          await qaPublishStep;
          // Do not call runnerA.settle() here: noopProvider keeps running (setInterval 60s) until finally stop() cancels then settles.
          if (
            !coordinator.store
              .getSharedRun(tenant, runId)!
              .coordination!.assignments.some(
                (a) => a.kind === 'qa' && a.sessionId === qaSessionAId && a.state === 'active',
              )
          ) {
            await runnerA.step();
          }

          // Peer runner-b remains ineligible.
          const peerQaInbox = await coordinator.request(
            'inbox',
            {
              contractVersion: '1.0',
              correlationId: 'peer-qa-inbox',
              scopeId: 'scope',
              sessionId: qaSessionBId,
              generation: qaSessionBGen,
              role: 'qa',
              limit: 20,
              waitMs: 0,
            },
            tokens.other,
          );
          expect(
            ((peerQaInbox.body.deliveries as Delivery[]) ?? []).some((d) => d.runId === runId),
          ).toBe(false);

          // Verify genuine automatic QA claim on runner-a with unchanged qaAttempt (0).
          const runAfterQaClaim = coordinator.store.getSharedRun(tenant, runId)!;
          expect(runAfterQaClaim.qaAttempt).toBe(0);
          expect(runAfterQaClaim.qaState).toBe('in_qa');
          const qaAssignment = runAfterQaClaim.coordination!.assignments.find(
            (a) => a.kind === 'qa' && a.sessionId === qaSessionAId && a.state === 'active',
          );
          expect(qaAssignment).toBeDefined();

          // Verify the actual positive evidence gate still blocks QA_PASS with no verdict or PR.
          const blockedQaPass = await coordinator.request(
            'qa_submit',
            {
              ...envelope('qa-pass-blocked'),
              runId,
              sessionId: qaSessionAId,
              generation: qaSessionAGen,
              processInstanceId: qaAssignment!.processInstanceId,
              assignmentId: qaAssignment!.assignmentId,
              token: String(
                proxy.capturedResponses.find(
                  (r) =>
                    r.status === 200 &&
                    r.req.kind === 'qa' &&
                    r.req.sessionId === qaSessionAId &&
                    r.body.assignmentId === qaAssignment!.assignmentId,
                )!.body.token,
              ),
              attempt: qaAssignment!.attempt,
              reviewedIntegrationSha: intSha,
              headSha: intSha,
              observedTreeSha: treeSha,
              worktreeDirty: false,
              verdict: 'QA_PASS',
              criteriaChecks: [{ criterion: 'Acceptance met', passed: true }],
              commandEvidence: [{ command: 'synth-qa', exitCode: 0 }],
              findings: [],
            },
            tokens.other,
          );
          expect(blockedQaPass.status).toBe(409);
          expect(blockedQaPass.body.code).toBe('DEPENDENCY_BLOCKED');

          const finalRun = coordinator.store.getSharedRun(tenant, runId)!;
          expect(finalRun.qaState).toBe('in_qa');
          expect(finalRun.qaReports ?? []).toHaveLength(0);
          expect(finalRun.deliveryPr).toBeUndefined();

          // Zero raw secret leakage across real systemd-run/bwrap runs and coordinator state.
          expect(JSON.stringify(runnerA.events)).not.toContain(SECRET_CANARY);
          expect(JSON.stringify(runnerB.events)).not.toContain(SECRET_CANARY);
          expect(
            JSON.stringify(coordinator.store.getSharedSession(tenant, qaSessionAId)),
          ).not.toContain(SECRET_CANARY);
          expect(
            JSON.stringify(coordinator.store.getSharedSession(tenant, qaSessionBId)),
          ).not.toContain(SECRET_CANARY);
        } finally {
          h.clock.now = prevNow;
          await runnerA.stop();
          await runnerB.stop();
          await proxy.close();
          await coordinator.close();
          await h.close();
        }
      }, 45_000);
    });
  },
);
