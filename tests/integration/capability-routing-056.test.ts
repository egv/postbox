import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { stringify as yaml } from 'yaml';
import { runPostbox } from '../../src/cli/postbox';
import type { RunnerServiceIo, ServiceExecutor } from '../../src/cli/runner-service';
import { buildApp } from '../../src/http/app';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { buildServices } from '../../src/services/container';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { canonicalCrewPayload, type Store } from '../../src/store/store';
import type { SharedGitHubExtendedApi, SharedGitHubPullRequest } from '../../src/domain/shared';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import {
  envelope,
  grantInput,
  hash,
  paths,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';
import { FakeWaker } from '../helpers';

type Rec = Record<string, unknown>;
type Session = { sessionId: string; generation: number };
type Reply = { status: number; body: Rec };
type Delivery = {
  messageId: string;
  runId: string;
  kind: string;
  taskId?: string;
  attempt: number;
  planningAttempt?: number;
  capabilities?: string[];
  sourceDigest?: string;
};
type Assignment = {
  assignmentId: string;
  token: string;
  processInstanceId: string;
  attempt: number;
  planningAttempt?: number;
  sourceDigest?: string;
  requiredChecks?: string[];
  artifacts: Array<{ uri: string; digest: string; kind: string; shareWithTaskIds: string[] }>;
};
type TaskLabel = { taskId: string; capabilities: string[]; reviewCapabilities: string[] };

const NOTICE = /Waiting on specialist host \(missing: ([^)]+)\)/;
/** The long multi-stage scenarios get load headroom: the shared CI host is often heavily loaded. */
const scenarioTimeout = 60_000;
/** The spec's own rule: `postbox` + `ios` issues and `ios/**` work run only where Xcode is. */
const iosXcodeRule = {
  id: 'ios-xcode',
  match: {
    labels: ['ios', 'swift'],
    paths: ['ios/**', '**/*.xcodeproj/**', '**/*.xcworkspace/**'],
    roles: ['dev', 'qa'],
  },
  requireCapabilities: ['macos', 'xcode'],
};
/** A rule that names `pm`: planning for such issues is itself specialist work. */
const xcodePlanRule = {
  id: 'xcode-plan',
  match: { labels: ['xcode-plan'], roles: ['pm'] },
  requireCapabilities: ['macos', 'xcode'],
};
const crewFile = (rules: unknown[]) => yaml({ placement: { rules } });

/** Narrow an `unknown` JSON value to a record. */
function obj(value: unknown): Rec {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a JSON object');
  return value as Rec;
}
function assignmentOf(body: Rec): Assignment {
  return {
    assignmentId: String(body.assignmentId),
    token: String(body.token),
    processInstanceId: String(body.processInstanceId),
    attempt: Number(body.attempt),
    ...(body.planningAttempt === undefined
      ? {}
      : { planningAttempt: Number(body.planningAttempt) }),
    ...(typeof body.sourceDigest === 'string' ? { sourceDigest: body.sourceDigest } : {}),
    requiredChecks: (body.requiredChecks as string[] | undefined) ?? [],
    artifacts: (body.artifacts as Assignment['artifacts'] | undefined) ?? [],
  };
}
/** A planner task; the contract requires `role: 'worker'`. */
function task(key: string, title: string, description: string, extra: Rec = {}): Rec {
  return {
    key,
    title,
    description,
    dependsOn: [],
    substantial: true,
    integration: false,
    role: 'worker',
    capabilities: [],
    reviewCapabilities: [],
    ...extra,
  };
}
/** Every plan needs exactly one integration task depending transitively on all others. */
function withIntegration(tasks: Rec[]): Rec[] {
  return [
    ...tasks,
    task('integration', 'Integration', 'Integrate all work.', {
      dependsOn: tasks.map(({ key }) => key),
      integration: true,
    }),
  ];
}

async function routingFixture(kind: 'memory' | 'sqlite' = 'memory') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'capability-routing-056-')));
  const checkout = join(root, 'checkout');
  const crewPath = join(checkout, '.postbox', 'crew.yaml');
  mkdirSync(join(checkout, '.postbox'), { recursive: true });
  writeFileSync(crewPath, crewFile([iosXcodeRule, xcodePlanRule]));
  // The only wiring: the operator's `owner/repo=checkout` mapping, read when the
  // coordinator is built. No test-only setter, no injected resolver.
  process.env.POSTBOX_SHARED_REPO_PATHS = `owner/repo=${checkout}`;
  let h: GitHubHarness;
  try {
    h = await githubHarness(kind);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  // Source and check evidence for outcomes, served like a real artifact origin.
  const files = new Map<string, string>();
  const artifacts = createServer(async (request, response) => {
    const path = files.get(request.url ?? '');
    if (!path) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(await readFile(path));
    } catch {
      response.writeHead(500);
      response.end();
    }
  });
  artifacts.listen(0, '127.0.0.1');
  await once(artifacts, 'listening');
  const address = artifacts.address();
  if (!address || typeof address === 'string') throw new Error('artifact fixture unavailable');
  const origin = `http://127.0.0.1:${address.port}`;
  h.services.config.shared!.artifactOrigins = [origin];

  // ---- identities -----------------------------------------------------------
  // user-a / pool-a: the Linux generalist and the Mac Mini dev, plus every tag a
  // host of that pool may advertise. user-b / pool-b: Linux-only review and QA.
  // user-c / pool-c: the Mac Mini's separately enrolled, QA-only identity.
  const isolated = (id: string) => ({ ...workspace, id });
  const control = isolated('workspace-control');
  const mac1 = isolated('workspace-mac-1');
  const mac2 = isolated('workspace-mac-2');
  const linuxB = isolated('workspace-b');
  const linuxBQa = isolated('workspace-b-qa');
  const macQaWorkspace = isolated('workspace-c-qa');
  const qaToken = 'fake-qa-mac';
  const [contributor, other] = [h.shared.credentials[1]!, h.shared.credentials[2]!];
  contributor.capabilities = ['linux', 'docker', 'macos', 'xcode', 'ios', 'qa'];
  contributor.maxConcurrent = 8;
  contributor.workspaces.push(control, mac1, mac2);
  other.capabilities = ['linux', 'docker', 'qa'];
  other.roles.push('qa');
  other.maxConcurrent = 4;
  other.workspaces.push(linuxBQa);
  h.shared.credentials.push({
    id: 'qa-mac',
    audience: 'shared-v1',
    tokenHash: hash(qaToken),
    userId: 'user-c',
    poolId: 'pool-c',
    scopeIds: ['scope'],
    permissions: ['contribute'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    roles: ['qa'],
    capabilities: ['macos', 'xcode', 'qa'],
    workspaces: [macQaWorkspace],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  });
  // The 045 publication seam: integration readback and PR delivery are stubbed;
  // every 056 decision below them (invitation, eligibility, claim, verdict) is real.
  const integration = { headSha: '2'.repeat(40), treeSha: '3'.repeat(40) };
  const pullRequests: SharedGitHubPullRequest[] = [];
  const extended: SharedGitHubExtendedApi = {
    async getIntegrationRevision() {
      return integration;
    },
    async listPullRequests(_scope, headBranch, baseBranch) {
      return pullRequests.filter(
        (pr) => pr.headBranch === headBranch && pr.baseBranch === baseBranch,
      );
    },
    async upsertPullRequest(_scope, input, authorize) {
      authorize?.();
      const pr = {
        number: 50,
        url: 'https://github.com/owner/repo/pull/50',
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        headSha: input.headSha,
      };
      pullRequests[0] = pr;
      return pr;
    },
  };
  Object.assign(h.services.config.shared!.github!, extended);

  // ---- transport --------------------------------------------------------------
  let store: Store = h.store;
  let request = h.request;
  const reopened: Array<{ app: ReturnType<typeof buildApp>; store: Store }> = [];
  const call = async (
    operation: string,
    body: unknown,
    token: string | null = tokens.operator,
  ): Promise<Reply> => {
    const reply = await request(operation, body, token);
    return { status: reply.status, body: reply.body as Rec };
  };
  const put = async (operation: string, body: unknown, token: string | null = tokens.operator) => {
    const reply = await call(operation, body, token);
    if (reply.status !== 200)
      throw new Error(`${operation} -> ${reply.status} ${JSON.stringify(reply.body)}`);
    return reply.body;
  };
  /** A coordinator restart: the same database opened by a freshly built coordinator. */
  async function reopen() {
    await h.services.shared!.webhooks.stop();
    store = new SqliteStore(h.dbPath);
    const services = buildServices(
      h.services.config,
      store,
      h.clock,
      h.spawner,
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    const app = buildApp(services);
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    reopened.push({ app, store });
    request = async (operation, body, token = tokens.operator) => {
      const response = await fetch(baseUrl + paths[operation], {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Rec };
    };
  }

  // ---- scope, grants, hosts --------------------------------------------------
  await put('scope_put', {
    ...scopeInput(),
    eligibleLabel: 'postbox',
    allowedPoolIds: ['pool-a', 'pool-b', 'pool-c'],
    maxConcurrent: 6,
  });
  await put(
    'grant_put',
    {
      ...grantInput(),
      roles: ['planner', 'worker', 'reviewer'],
      capabilities: ['linux', 'docker', 'macos', 'xcode', 'ios', 'qa'],
      workspaces: [workspace, control, mac1, mac2],
      maxConcurrent: 8,
    },
    tokens.contributor,
  );
  await put(
    'grant_put',
    {
      ...grantInput('grant-b'),
      poolId: 'pool-b',
      roles: ['worker', 'reviewer', 'qa'],
      capabilities: ['linux', 'docker', 'qa'],
      workspaces: [linuxB, linuxBQa],
      maxConcurrent: 4,
    },
    tokens.other,
  );
  await put(
    'grant_put',
    {
      ...grantInput('grant-c'),
      poolId: 'pool-c',
      roles: ['qa'],
      capabilities: ['macos', 'xcode', 'qa'],
      workspaces: [macQaWorkspace],
      maxConcurrent: 2,
    },
    qaToken,
  );
  let registrations = 0;
  const register = async (token: string, input: Rec): Promise<Session> => {
    // Every request ID is unique: a reused ID with a changed payload is a replay conflict.
    const body = await put(
      'host_register',
      { ...registerInput(`register-${++registrations}`), ...input },
      token,
    );
    return { sessionId: String(body.sessionId), generation: Number(body.generation) };
  };
  const hosts = {
    /** The central Linux server: plans, reviews and takes unpinned work. */
    linux: () =>
      register(tokens.contributor, {
        hostId: 'host-linux',
        agentId: 'agent-linux',
        bootId: 'boot-linux',
        roles: ['planner', 'worker', 'reviewer'],
        capabilities: ['linux', 'docker'],
        workspaceIds: [workspace.id, control.id],
        maxConcurrent: 2,
      }),
    /** The Mac Mini. Re-registering the same host fences its previous session. */
    mac: (capabilities: string[] = ['macos', 'xcode', 'ios'], extra: Rec = {}) =>
      register(tokens.contributor, {
        hostId: 'host-mac-mini',
        agentId: 'agent-mac',
        bootId: 'boot-mac',
        roles: ['worker'],
        capabilities,
        workspaceIds: [mac1.id, mac2.id],
        maxConcurrent: 2,
        ...extra,
      }),
    linuxReviewer: () =>
      register(tokens.other, {
        hostId: 'host-linux-b',
        agentId: 'agent-linux-b',
        bootId: 'boot-linux-b',
        roles: ['worker', 'reviewer'],
        capabilities: ['linux', 'docker'],
        workspaceIds: [linuxB.id],
        maxConcurrent: 2,
      }),
    linuxQa: () =>
      register(tokens.other, {
        hostId: 'host-linux-b',
        agentId: 'agent-linux-qa',
        bootId: 'boot-linux-b',
        roles: ['qa'],
        capabilities: ['linux', 'docker', 'qa'],
        workspaceIds: [linuxBQa.id],
        maxConcurrent: 1,
      }),
    macQa: () =>
      register(qaToken, {
        hostId: 'host-mac-mini',
        agentId: 'agent-mac-qa',
        bootId: 'boot-mac-qa',
        roles: ['qa'],
        capabilities: ['macos', 'xcode', 'qa'],
        workspaceIds: [macQaWorkspace.id],
        maxConcurrent: 1,
      }),
  };

  // ---- run accessors -----------------------------------------------------------
  let runId = '';
  const run = () => obj(store.getSharedRun(tenant, runId));
  const taskLabels = (): Record<string, TaskLabel> => {
    const out: Record<string, TaskLabel> = {};
    for (const [taskId, value] of Object.entries(obj(run().taskLabels))) {
      const label = obj(value);
      out[String(label.key)] = {
        taskId,
        capabilities: label.capabilities as string[],
        reviewCapabilities: label.reviewCapabilities as string[],
      };
    }
    return out;
  };
  const inbox = async (session: Session, role: string, token: string): Promise<Delivery[]> => {
    const body = await put(
      'inbox',
      {
        contractVersion: '1.0',
        correlationId: 'inbox',
        scopeId: 'scope',
        ...session,
        role,
        limit: 100,
        waitMs: 0,
      },
      token,
    );
    return (body.deliveries as Delivery[]).filter((delivery) => delivery.runId === runId);
  };
  const claim = (session: Session, token: string, input: Rec) =>
    call('claim', { ...envelope(String(input.requestId)), runId, ...session, ...input }, token);
  const heartbeat = (session: Session, token: string, activity: string, id: string) =>
    put('heartbeat', { ...envelope(id), scopeId: 'scope', ...session, activity }, token);
  const admit = async (
    labels: string[],
    title = 'Ship the iOS client',
    body = 'Implement the scoped work.',
  ) => {
    h.parent.labels = labels.map((name) => ({ name }));
    h.parent.title = title;
    h.parent.body = body;
    const reply = await call('admit', {
      ...envelope('admit'),
      scopeId: 'scope',
      parentIssueId: '30',
      parentIssueNumber: 1,
    });
    if (reply.status === 200) runId = String(reply.body.runId);
    return reply;
  };
  /** Linux-or-Mac `session` plans `tasks`; the planner must hold the `planner` role. */
  const plan = async (session: Session, token: string, tasks: Rec[]) => {
    const invitation = (await inbox(session, 'planner', token)).find(
      (delivery) => delivery.kind === 'planning_request',
    );
    expect(invitation, 'planner received no planning invitation').toBeDefined();
    const claimed = obj(
      await put(
        'claim',
        {
          ...envelope('planning-claim'),
          runId,
          ...session,
          kind: 'planning',
          processInstanceId: 'process-planning',
          invitationMessageId: invitation!.messageId,
          expectedPlanningAttempt: invitation!.planningAttempt,
          designReviewReceiptId: 'design',
        },
        token,
      ),
    );
    const design = obj(claimed.designAuthorization);
    const status = obj(
      await put('status', { contractVersion: '1.0', correlationId: 'status', runId }),
    );
    return obj(
      await put(
        'plan',
        {
          ...envelope('plan'),
          runId,
          ...session,
          assignmentId: claimed.assignmentId,
          token: claimed.token,
          processInstanceId: claimed.processInstanceId,
          planningAttempt: claimed.planningAttempt,
          expectedRevision: status.revision,
          designManifestDigest: design.manifestDigest,
          designReviewReceiptId: design.receiptId,
          expectedDesignRegistryRevision: design.registryRevision,
          tasks,
        },
        token,
      ),
    ).tasks as Array<{ taskId: string; key: string }>;
  };
  /** Publish source and check evidence the way a worker does, and return the outcome fields. */
  const publish = async (id: string, assignment: Assignment) => {
    // As in the real pipeline, the source digest is the digest of the reviewed commit.
    const reviewedSha = hash(`${runId}:${id}`).slice(0, 40);
    const directory = join(root, 'artifacts', id);
    mkdirSync(directory, { recursive: true });
    const sourceDigest = hash(reviewedSha);
    const evidence = canonicalCrewPayload({
      command: 'npm test',
      exitCode: 0,
      checks: (assignment.requiredChecks ?? []).map((name) => ({ name, status: 'pass' })),
      sourceDigest,
    });
    const evidenceDigest = hash(evidence);
    writeFileSync(join(directory, 'source'), reviewedSha);
    writeFileSync(join(directory, 'evidence'), evidence);
    files.set(`/${id}/source`, join(directory, 'source'));
    files.set(`/${id}/evidence`, join(directory, 'evidence'));
    const shareWith = Object.values(taskLabels()).map(({ taskId }) => taskId);
    return {
      reviewedSha,
      sourceDigest,
      evidenceDigest,
      checks: (assignment.requiredChecks ?? []).map((name) => ({
        name,
        status: 'pass',
        evidenceDigest,
      })),
      artifacts: [
        {
          kind: 'source',
          uri: `${origin}/${id}/source`,
          digest: sourceDigest,
          shareWithTaskIds: shareWith,
        },
        {
          kind: 'evidence',
          uri: `${origin}/${id}/evidence`,
          digest: evidenceDigest,
          shareWithTaskIds: shareWith,
        },
      ],
    };
  };
  /** The reviewer's own verification of the published bytes, yielding its evidence digest. */
  const verifySource = async (assignment: Assignment) => {
    const source = assignment.artifacts.find((a) => a.kind === 'source');
    const evidence = assignment.artifacts.find((a) => a.kind === 'evidence');
    if (!source || !evidence) throw new Error('review artifacts missing');
    const reviewed = await (await fetch(source.uri)).text();
    expect(hash(reviewed)).toBe(source.digest);
    expect(hash(reviewed)).toBe(assignment.sourceDigest);
    const bytes = await (await fetch(evidence.uri)).text();
    expect(hash(bytes)).toBe(evidence.digest);
    expect(JSON.parse(bytes)).toMatchObject({ exitCode: 0 });
    return hash(`independent verification ${source.digest}`);
  };
  const claimWork = async (session: Session, token: string, key: string, id: string) => {
    const { taskId } = taskLabels()[key]!;
    const invitation = (await inbox(session, 'worker', token)).find(
      (delivery) => delivery.kind === 'work_available' && delivery.taskId === taskId,
    );
    expect(invitation, `${id}: no work invitation for ${key}`).toBeDefined();
    return claim(session, token, {
      requestId: id,
      kind: 'work',
      processInstanceId: `process-${id}`,
      invitationMessageId: invitation!.messageId,
      taskId,
      expectedAttempt: invitation!.attempt,
    });
  };
  const reviewedShas = new Map<string, string>();
  /** `session` claims task `key` and reports a completed outcome. */
  const complete = async (session: Session, token: string, key: string, id: string) => {
    const reply = await claimWork(session, token, key, id);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const assignment = assignmentOf(reply.body);
    const published = await publish(id, assignment);
    reviewedShas.set(taskLabels()[key]!.taskId, published.reviewedSha);
    await put(
      'outcome',
      {
        ...envelope(`outcome-${id}`),
        runId,
        ...session,
        taskId: taskLabels()[key]!.taskId,
        assignmentId: assignment.assignmentId,
        attempt: assignment.attempt,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        outcome: 'completed',
        sourceDigest: published.sourceDigest,
        evidenceDigest: published.evidenceDigest,
        checks: published.checks,
        artifacts: published.artifacts,
      },
      token,
    );
  };
  /** `session` (an independent reviewer) claims the review of task `key` and ships it. */
  const ship = async (session: Session, token: string, key: string, id: string) => {
    const { taskId } = taskLabels()[key]!;
    const invitation = (await inbox(session, 'reviewer', token)).find(
      (delivery) => delivery.kind === 'review_available' && delivery.taskId === taskId,
    );
    expect(invitation, `${id}: no review invitation for ${key}`).toBeDefined();
    const reply = await claim(session, token, {
      requestId: id,
      kind: 'review',
      processInstanceId: `process-${id}`,
      invitationMessageId: invitation!.messageId,
      taskId,
      expectedAttempt: invitation!.attempt,
      expectedSourceDigest: invitation!.sourceDigest,
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    const assignment = assignmentOf(reply.body);
    await put(
      'review',
      {
        ...envelope(`review-${id}`),
        runId,
        ...session,
        taskId,
        assignmentId: assignment.assignmentId,
        attempt: assignment.attempt,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        sourceDigest: assignment.sourceDigest,
        evidenceDigest: await verifySource(assignment),
        decision: 'SHIP',
        feedback: 'Independently verified the published source and check evidence',
      },
      token,
    );
  };
  /**
   * The git-state ledger rows `PoolInvitesService` writes once every reviewed task
   * is published (045). Seeding them lets the real delivery path move the run
   * into QA; nothing about capability routing is seeded.
   */
  const confirmPublication = () => {
    const now = h.clock.now().toISOString();
    const baseSha = '1'.repeat(40);
    store.transaction(() => {
      store.upsertRunGitState({
        crewRunId: runId,
        tenantId: tenant,
        baseBranch: 'main',
        baseSha,
        integrationBranch: `postbox/run-${runId}`,
        integrationSha: integration.headSha,
        updatedAt: now,
      });
      for (const { taskId } of Object.values(taskLabels()))
        store.upsertTaskAttemptGit({
          crewRunId: runId,
          tenantId: tenant,
          taskId,
          attempt: store.getTask(tenant, taskId)!.attempt,
          baseSha,
          reviewedSha: reviewedShas.get(taskId) ?? null,
          integratedSha: integration.headSha,
          rescueRef: null,
          updatedAt: now,
        });
    });
  };
  const reconcile = (id: string) => put('reconcile', { ...envelope(id), runId });
  const status = () => put('status', { contractVersion: '1.0', correlationId: 'status', runId });
  /** The rendered GitHub Dashboard comment, as the projector posted it. */
  const dashboardComment = () =>
    h.comments
      .map((comment) => String(comment.body))
      .find((body) => body.startsWith(`<!-- postbox:${tenant}:${runId}:dashboard -->`)) ?? '';
  const qaClaimInput = (session: Session, invitation: Delivery, id: string) => ({
    ...envelope(id),
    runId,
    ...session,
    kind: 'qa',
    processInstanceId: `process-${id}`,
    invitationMessageId: invitation.messageId,
    expectedAttempt: invitation.attempt,
    expectedIntegrationSha: integration.headSha,
  });
  const qaVerdict = (session: Session, assignment: Assignment) =>
    h.app.inject({
      method: 'POST',
      url: '/v1/shared/qa/verdicts',
      headers: { authorization: `Bearer ${qaToken}` },
      payload: {
        ...envelope('qa-report'),
        runId,
        ...session,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        attempt: assignment.attempt,
        reviewedIntegrationSha: integration.headSha,
        headSha: integration.headSha,
        observedTreeSha: integration.treeSha,
        worktreeDirty: false,
        verdict: 'QA_PASS',
        criteriaChecks: [
          {
            criterion: 'Specialist work ran only on hosts advertising macos and xcode',
            passed: true,
            evidence: 'Assignment records name host-mac-mini',
          },
        ],
        commandEvidence: [{ command: 'npm test', exitCode: 0, evidence: '056 suites passed' }],
        findings: [],
      },
    });
  // Mission Control reads the live store, so diagnostics are never stale.
  const mission = h.services.missionControl;
  const authorized = new Set(['scope']);
  const board = () => mission.getBoard(tenant, runId, authorized);
  const nowBoard = () => {
    const snapshot = mission.getNow(tenant, {}, authorized);
    return [
      ...snapshot.buckets.needsAttention,
      ...snapshot.buckets.active,
      ...snapshot.buckets.recentCompleted,
    ].find((candidate) => candidate.runId === runId);
  };
  const card = (title: string, from = board()) =>
    from.tasks.find((candidate) => candidate.title === title);

  const close = async () => {
    try {
      for (const { app, store: opened } of reopened) {
        await app.close();
        opened.close();
      }
    } finally {
      try {
        artifacts.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          artifacts.close((error) => (error ? reject(error) : resolve())),
        );
      } finally {
        await h.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  };
  return {
    h,
    crewPath,
    qaToken,
    integration,
    pullRequests,
    reopen,
    put,
    call,
    inbox,
    claim,
    heartbeat,
    register: hosts,
    admit,
    plan,
    taskLabels,
    run,
    complete,
    ship,
    claimWork,
    confirmPublication,
    reconcile,
    status,
    dashboardComment,
    qaClaimInput,
    qaVerdict,
    board,
    nowBoard,
    card,
    close,
  };
}

afterEach(async () => {
  delete process.env.POSTBOX_SHARED_REPO_PATHS;
});

describe('056 SC-001 / US1 label and path placement routing', () => {
  it(
    'scenario A: a postbox+ios issue routes every dev task and the QA stage to the Mac Mini while pm and reviewer run on Linux',
    async () => {
      const f = await routingFixture();
      try {
        const linux = await f.register.linux();
        const mac = await f.register.mac();
        const reviewer = await f.register.linuxReviewer();
        const linuxQa = await f.register.linuxQa();
        const macQa = await f.register.macQa();
        const admitted = await f.admit(['postbox', 'ios']);
        expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
        // pm is not in the rule's roles: planning stays unrestricted, labels are kept.
        expect(f.run()).toMatchObject({ issueLabels: ['postbox', 'ios'] });
        expect(f.run()).not.toHaveProperty('planningCapabilities');
        // The planner tries to omit the tags and to weaken them to `ios` alone.
        await f.plan(linux, tokens.contributor, [
          task('a', 'Backend endpoint', 'Extend `backend/api.ts` with the new endpoint.'),
          task('b', 'Auth screen', 'Implement `ios/App/Auth.swift`.', { capabilities: ['ios'] }),
          task('integration', 'Integration', 'Integrate all work.', {
            dependsOn: ['a', 'b'],
            integration: true,
          }),
        ]);
        expect(f.taskLabels()).toEqual({
          a: {
            taskId: expect.any(String),
            capabilities: ['macos', 'xcode'],
            reviewCapabilities: [],
          },
          b: {
            taskId: expect.any(String),
            capabilities: ['macos', 'xcode', 'ios'],
            reviewCapabilities: [],
          },
          integration: {
            taskId: expect.any(String),
            capabilities: ['macos', 'xcode'],
            reviewCapabilities: [],
          },
        });
        expect(f.run().qaCapabilities).toEqual(['macos', 'xcode']);
        // Zero misrouted invitations: Linux (dev and QA alike) is offered nothing.
        expect(await f.inbox(linux, 'worker', tokens.contributor)).toEqual([]);
        expect(await f.inbox(linuxQa, 'qa', tokens.other)).toEqual([]);
        const { a, b } = f.taskLabels();
        const macWork = await f.inbox(mac, 'worker', tokens.contributor);
        // Inbox order is newest-first, so match by task, not position.
        expect(Object.fromEntries(macWork.map((d) => [d.taskId, d.capabilities]))).toEqual({
          [a!.taskId]: ['macos', 'xcode'],
          [b!.taskId]: ['macos', 'xcode', 'ios'],
        });
        // Not even the exact invitation lets Linux claim the pinned task.
        const pinned = macWork.find((delivery) => delivery.taskId === b!.taskId)!;
        const denied = await f.claim(linux, tokens.contributor, {
          requestId: 'linux-b',
          kind: 'work',
          processInstanceId: 'process-linux-b',
          invitationMessageId: pinned.messageId,
          taskId: b!.taskId,
          expectedAttempt: pinned.attempt,
        });
        expect(denied).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
        // The Mac Mini completes every dev task; an unrestricted Linux reviewer ships each.
        for (const key of ['a', 'b', 'integration']) {
          await f.complete(mac, tokens.contributor, key, `mac-${key}`);
          const reviews = await f.inbox(reviewer, 'reviewer', tokens.other);
          const invitation = reviews.find(
            (delivery) =>
              delivery.kind === 'review_available' &&
              delivery.taskId === f.taskLabels()[key]!.taskId,
          );
          expect(invitation, `review invitation for ${key}`).toBeDefined();
          expect(invitation!.capabilities).toEqual([]);
          await f.ship(reviewer, tokens.other, key, `review-${key}`);
        }
        expect((await f.status()).state).toBe('executing');
        // Every task is reviewed; the published integration moves the run into QA.
        f.confirmPublication();
        await f.reconcile('confirm');
        expect(f.run()).toMatchObject({
          stage: 'in_qa',
          qaState: 'in_qa',
          qaAttempt: 0,
          reviewedIntegrationSha: f.integration.headSha,
        });
        expect(await f.inbox(linuxQa, 'qa', tokens.other)).toEqual([]);
        const [qa] = await f.inbox(macQa, 'qa', f.qaToken);
        expect(qa).toMatchObject({
          kind: 'qa_available',
          attempt: 0,
          capabilities: ['macos', 'xcode'],
        });
        const linuxQaDenied = await f.claim(
          linuxQa,
          tokens.other,
          f.qaClaimInput(linuxQa, qa!, 'linux-qa'),
        );
        expect(linuxQaDenied).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
        // The Mac Mini's QA identity verifies the integration and passes it.
        const claimed = await f.claim(macQa, f.qaToken, f.qaClaimInput(macQa, qa!, 'mac-qa'));
        expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
        expect(claimed.body).toMatchObject({
          kind: 'qa',
          attempt: 0,
          workspaceId: 'workspace-c-qa',
        });
        const verdict = await f.qaVerdict(macQa, assignmentOf(claimed.body));
        expect(verdict.statusCode, verdict.body).toBe(200);
        expect(verdict.json()).toMatchObject({ verdict: 'QA_PASS' });
        expect(f.run()).toMatchObject({
          qaState: 'passed',
          qaReports: [{ attempt: 0, verdict: 'QA_PASS' }],
        });
        // QA_PASS on the pinned integration delivers the run.
        expect(await f.status()).toMatchObject({
          state: 'done',
          stage: 'delivered',
          deliveryPr: { prNumber: 50, headSha: f.integration.headSha, baseBranch: 'main' },
        });
        expect(f.pullRequests).toHaveLength(1);
        await f.reconcile('delivered');
        expect(f.dashboardComment()).toContain('Stage: Delivered');
        expect(f.dashboardComment()).not.toMatch(NOTICE);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it('scenario B: an unlabeled issue keeps the backend task on Linux and pins only the ios task to the Mac Mini', async () => {
    const f = await routingFixture();
    try {
      const linux = await f.register.linux();
      const mac = await f.register.mac();
      expect((await f.admit(['postbox'], 'Add the auth screen')).status).toBe(200);
      await f.plan(
        linux,
        tokens.contributor,
        withIntegration([
          task('a', 'Backend endpoint', 'Extend `backend/api.ts` with the new endpoint.'),
          task('b', 'Auth screen', 'Implement `ios/App/Auth.swift`.'),
        ]),
      );
      // Each task is placed by its OWN paths: the backend task inherits nothing from its sibling.
      expect(f.taskLabels()).toEqual({
        a: { taskId: expect.any(String), capabilities: [], reviewCapabilities: [] },
        b: { taskId: expect.any(String), capabilities: ['macos', 'xcode'], reviewCapabilities: [] },
        integration: { taskId: expect.any(String), capabilities: [], reviewCapabilities: [] },
      });
      expect(f.run().qaCapabilities).toEqual(['macos', 'xcode']);
      const { a, b } = f.taskLabels();
      const linuxWork = await f.inbox(linux, 'worker', tokens.contributor);
      expect(linuxWork.map((delivery) => delivery.taskId)).toEqual([a!.taskId]);
      // The Mac may take the unrestricted backend task too, but it is the only host offered the ios task.
      const macWork = await f.inbox(mac, 'worker', tokens.contributor);
      expect(Object.fromEntries(macWork.map((d) => [d.taskId, d.capabilities]))).toEqual({
        [a!.taskId]: [],
        [b!.taskId]: ['macos', 'xcode'],
      });
      const pinned = macWork.find((delivery) => delivery.taskId === b!.taskId)!;
      const denied = await f.claim(linux, tokens.contributor, {
        requestId: 'linux-b',
        kind: 'work',
        processInstanceId: 'process-linux-b',
        invitationMessageId: pinned.messageId,
        taskId: b!.taskId,
        expectedAttempt: pinned.attempt,
      });
      expect(denied).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
      await f.complete(linux, tokens.contributor, 'a', 'linux-a');
      await f.complete(mac, tokens.contributor, 'b', 'mac-b');
      expect(
        Object.values(f.taskLabels()).map(({ taskId }) => f.h.store.getTask(tenant, taskId)!.state),
      ).toEqual(['completed', 'completed', 'blocked']);
    } finally {
      await f.close();
    }
  });

  it('scenario C: a Mac advertising only macos cannot see or claim a macos+xcode task', async () => {
    const f = await routingFixture();
    try {
      const linux = await f.register.linux();
      const mac = await f.register.mac();
      const partial = await f.register.mac(['macos'], {
        hostId: 'host-mac-partial',
        agentId: 'agent-mac-partial',
        bootId: 'boot-mac-partial',
      });
      expect((await f.admit(['postbox', 'ios'])).status).toBe(200);
      await f.plan(
        linux,
        tokens.contributor,
        withIntegration([task('b', 'Auth screen', 'Implement `ios/App/Auth.swift`.')]),
      );
      const [pinned] = await f.inbox(mac, 'worker', tokens.contributor);
      expect(await f.inbox(partial, 'worker', tokens.contributor)).toEqual([]);
      const denied = await f.claim(partial, tokens.contributor, {
        requestId: 'partial-b',
        kind: 'work',
        processInstanceId: 'process-partial-b',
        invitationMessageId: pinned!.messageId,
        taskId: f.taskLabels().b!.taskId,
        expectedAttempt: pinned!.attempt,
      });
      expect(denied).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
      // The capable Mac still claims it.
      expect(
        (
          await f.claim(mac, tokens.contributor, {
            requestId: 'mac-b',
            kind: 'work',
            processInstanceId: 'process-mac-b',
            invitationMessageId: pinned!.messageId,
            taskId: f.taskLabels().b!.taskId,
            expectedAttempt: pinned!.attempt,
          })
        ).status,
      ).toBe(200);
    } finally {
      await f.close();
    }
  });

  it('a rule naming pm pins planning to the Mac Mini; Linux never plans it and the notice clears when the Mac registers', async () => {
    const f = await routingFixture();
    try {
      const linux = await f.register.linux();
      expect((await f.admit(['postbox', 'xcode-plan'], 'Plan the iOS build')).status).toBe(200);
      expect(f.run()).toMatchObject({
        issueLabels: ['postbox', 'xcode-plan'],
        planningCapabilities: ['macos', 'xcode'],
      });
      expect(await f.inbox(linux, 'planner', tokens.contributor)).toEqual([]);
      expect(f.board()).toMatchObject({
        state: 'planning',
        waitReason: 'waiting_on_planner',
        waitDiagnostic: {
          code: 'waiting_on_planner',
          detail: 'Waiting on specialist host (missing: macos, xcode)',
          missingCapabilities: ['macos', 'xcode'],
        },
      });
      expect(f.nowBoard()).toMatchObject({
        waitDiagnostic: { missingCapabilities: ['macos', 'xcode'] },
      });
      await f.reconcile('planning-dashboard');
      expect(f.dashboardComment()).toMatch(
        /- Planning — Waiting on specialist host \(missing: macos, xcode\)/,
      );
      const mac = await f.register.mac(['macos', 'xcode', 'ios'], { roles: ['planner', 'worker'] });
      expect(f.board().waitDiagnostic).not.toHaveProperty('missingCapabilities');
      await f.reconcile('planning-online');
      expect(f.dashboardComment()).not.toMatch(NOTICE);
      const [planning] = await f.inbox(mac, 'planner', tokens.contributor);
      expect(planning).toMatchObject({ kind: 'planning_request', planningAttempt: 0 });
      expect(await f.inbox(linux, 'planner', tokens.contributor)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it('keeps the mapped repository rules across a coordinator restart before the plan', async () => {
    const f = await routingFixture('sqlite');
    try {
      const linux = await f.register.linux();
      expect((await f.admit(['postbox'], 'Restart before planning')).status).toBe(200);
      // A real restart: the old coordinator stops, a new one opens the same database and
      // resolves the rules again from the operator mapping and the repository's crew.yaml.
      await f.reopen();
      expect(f.run()).toMatchObject({ issueLabels: ['postbox'], planningState: 'queued' });
      await f.plan(
        linux,
        tokens.contributor,
        withIntegration([task('b', 'Auth screen', 'Implement `ios/App/Auth.swift`.')]),
      );
      expect(f.taskLabels().b!.capabilities).toEqual(['macos', 'xcode']);
      expect(f.run().qaCapabilities).toEqual(['macos', 'xcode']);
    } finally {
      await f.close();
    }
  });

  it('fails closed: a malformed mapped crew.yaml rejects admission and creates no run', async () => {
    const f = await routingFixture();
    try {
      await f.register.linux();
      writeFileSync(
        f.crewPath,
        crewFile([{ id: 'bad-qa', match: { labels: ['postbox'] }, requireCapabilities: ['qa'] }]),
      );
      const reply = await f.admit(['postbox'], 'Bad rule');
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ code: 'INVALID_BODY' });
      expect(JSON.stringify(reply.body)).toContain('bad-qa');
      expect(f.h.store.listSharedRuns(tenant)).toEqual([]);
    } finally {
      await f.close();
    }
  });
});

describe('056 SC-002 / US2 missing-capability starvation diagnostics', () => {
  const starved = (missing: string[]) => ({
    waitReason: 'waiting_on_worker_slot',
    waitDiagnostic: {
      code: 'waiting_on_worker_slot',
      detail: `Waiting on specialist host (missing: ${missing.join(', ')})`,
      missingCapabilities: missing,
      capabilityStarvation: { required: ['macos', 'xcode'], missing },
    },
  });
  it(
    'names the missing host in Mission Control and the GitHub Dashboard until an eligible Mac is online',
    async () => {
      const f = await routingFixture();
      try {
        const linux = await f.register.linux();
        expect((await f.admit(['postbox', 'ios'])).status).toBe(200);
        await f.plan(
          linux,
          tokens.contributor,
          withIntegration([
            task('a', 'Backend endpoint', 'Extend `backend/api.ts`.'),
            task('b', 'Auth screen', 'Implement `ios/App/Auth.swift`.'),
          ]),
        );
        const titles = ['Backend endpoint', 'Auth screen'];
        const expectStarved = (missing: string[]) => {
          for (const title of titles) {
            expect(f.card(title), title).toMatchObject(starved(missing));
            expect(f.card(title, f.nowBoard()!), `now: ${title}`).toMatchObject({
              waitDiagnostic: { missingCapabilities: missing },
            });
          }
          expect(f.board().waitDiagnostic).toMatchObject({ missingCapabilities: missing });
          expect(f.nowBoard()!.waitDiagnostic).toMatchObject({ missingCapabilities: missing });
        };
        // Only the Linux server is online: both tasks wait on the specialist host.
        expectStarved(['macos', 'xcode']);
        expect(await f.inbox(linux, 'worker', tokens.contributor)).toEqual([]);
        await f.reconcile('starved');
        expect(f.dashboardComment()).toMatch(
          /- Backend endpoint — Waiting on specialist host \(missing: macos, xcode\)/,
        );
        expect(f.dashboardComment().match(/Waiting on specialist host/g)).toHaveLength(2);
        // A partial Mac (no xcode) narrows the gap to xcode and still cannot claim.
        await f.register.mac(['macos']);
        expectStarved(['xcode']);
        await f.reconcile('partial');
        expect(f.dashboardComment()).toMatch(
          /- Backend endpoint — Waiting on specialist host \(missing: xcode\)/,
        );
        // A capable Mac that is draining cannot take new work, so the wait is back to the full set.
        const mac = await f.register.mac();
        await f.heartbeat(mac, tokens.contributor, 'draining', 'hb-draining');
        expectStarved(['macos', 'xcode']);
        await f.reconcile('draining');
        expect(f.dashboardComment()).toMatch(
          /- Backend endpoint — Waiting on specialist host \(missing: macos, xcode\)/,
        );
        // Back to work: the notice clears at once in Mission Control and on the next reconciliation.
        await f.heartbeat(mac, tokens.contributor, 'working', 'hb-working');
        for (const title of titles)
          expect(f.card(title), title).not.toHaveProperty('waitDiagnostic.missingCapabilities');
        expect(f.board().waitDiagnostic ?? {}).not.toHaveProperty('missingCapabilities');
        expect(f.nowBoard()!.waitDiagnostic ?? {}).not.toHaveProperty('missingCapabilities');
        await f.reconcile('online');
        expect(f.dashboardComment()).not.toMatch(NOTICE);
        // Claiming it keeps the run clear.
        await f.complete(mac, tokens.contributor, 'a', 'mac-a');
        expect(f.board().waitDiagnostic ?? {}).not.toHaveProperty('missingCapabilities');
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );
});

describe('056 SC-003 / US3 postbox service install|status|uninstall', () => {
  const coordinatorUrl = 'https://operator:secret-token@gw.example.test:8443/base?token=abc#frag';
  const secrets = [
    'operator:',
    'secret-token',
    'token=abc',
    '#frag',
    '/base?',
    'runner-secret-token',
    'credential-secret',
  ];
  const tmpDir = (prefix: string) =>
    realpathSync(mkdtempSync(join(tmpdir(), `postbox-056-${prefix}-`)));
  const writePrivateJson = (path: string, value: unknown) =>
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  /** In-memory CLI streams plus a recording executor standing in for systemctl/launchctl. */
  function cliIo() {
    let stdout = '';
    let stderr = '';
    const execCalls: string[][] = [];
    const sink = (keep: (text: string) => void) =>
      new Writable({
        write(chunk, _encoding, callback) {
          keep(chunk.toString());
          callback();
        },
      });
    const exec: ServiceExecutor = async (command, args) => {
      execCalls.push([command, ...args]);
      return { stdout: '', stderr: '' };
    };
    const io: RunnerServiceIo = {
      stdout: sink((text) => (stdout += text)),
      stderr: sink((text) => (stderr += text)),
      exec,
    };
    return {
      io,
      stdout: () => stdout,
      stderr: () => stderr,
      execCalls,
      reset: () => {
        stdout = '';
        stderr = '';
      },
    };
  }
  /** An isolated, enrolled POSTBOX_HOME with a live daemon record. */
  function enrolledHome() {
    const home = tmpDir('home');
    writePrivateJson(join(home, 'config.json'), {
      scopeId: 'ios',
      coordinatorUrl,
      repoScope: 'owner/repo',
      hostId: 'mac-mini',
      hostLabel: 'Mac Mini',
      allowedRoles: ['dev'],
      capabilities: ['macos', 'xcode'],
      runnerToken: 'runner-secret-token',
    });
    mkdirSync(join(home, 'credentials'), { mode: 0o700 });
    writePrivateJson(join(home, 'credentials', 'ios'), { token: 'credential-secret' });
    writePrivateJson(join(home, 'daemon.json'), {
      online: true,
      pid: process.pid,
      draining: false,
      paused: false,
      busySlots: 1,
      maxSlots: 2,
      provider: 'pi',
      waitReason: 'none',
      slots: [{ kind: 'work', pulse: { phase: 'testing', summary: 'Running xcodebuild' } }],
    });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, POSTBOX_HOME: home };
    return { home, env };
  }
  /** Balanced, properly declared XML: every opened tag is closed in order. */
  function expectWellFormedPlist(plist: string) {
    expect(plist).toMatch(
      /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist [^\n]+>\n<plist version="1\.0">\n<dict>\n/,
    );
    const stack: string[] = [];
    for (const [, closing, name, selfClosing] of plist.matchAll(/<(\/?)([A-Za-z]+)[^>]*?(\/?)>/g)) {
      if (selfClosing) continue;
      if (closing) expect(stack.pop(), `</${name}>`).toBe(name);
      else stack.push(name!);
    }
    expect(stack).toEqual([]);
    expect(plist.trimEnd().endsWith('</plist>')).toBe(true);
  }
  /** INI-shaped unit: section headers in lifecycle order, every other line a `Key=Value`. */
  function expectSystemdUnit(unit: string) {
    const sections: string[] = [];
    for (const line of unit.trimEnd().split('\n')) {
      if (line === '' || line.startsWith('#')) continue;
      const section = line.match(/^\[([A-Za-z]+)\]$/);
      if (section) sections.push(section[1]!);
      else expect(line, line).toMatch(/^[A-Z][A-Za-z]*=.+$/);
    }
    expect(sections).toEqual(['Unit', 'Service', 'Install']);
  }

  it('install --dry-run renders a well-formed launchd plist and systemd unit with a 300 s drain, Xcode PATH and zero credentials', async () => {
    const { home, env } = enrolledHome();
    try {
      const mac = cliIo();
      expect(
        await runPostbox(
          ['service', 'install', '--dry-run', '--platform', 'darwin', '--json'],
          env,
          mac.io,
        ),
      ).toBe(0);
      const summary = obj(JSON.parse(mac.stdout()));
      expect(summary).toMatchObject({
        platform: 'darwin',
        serviceName: 'app.postbox.runner.ios',
        scopeId: 'ios',
        postboxHome: home,
        coordinator: 'https://gw.example.test:8443',
        dryRun: true,
      });
      const plist = String(summary.content);
      expectWellFormedPlist(plist);
      for (const [key, value] of [
        ['KeepAlive', '<true/>'],
        ['RunAtLoad', '<true/>'],
        ['ExitTimeOut', '<integer>300</integer>'],
        ['POSTBOX_COORDINATOR_URL', '<string>https://gw.example.test:8443</string>'],
        ['POSTBOX_HOME', `<string>${home}</string>`],
      ] as const)
        expect(plist).toContain(`<key>${key}</key>\n  ${value}`);
      expect(plist).toContain('/Applications/Xcode.app/Contents/Developer/usr/bin');
      expect(plist).toContain(`<string>${join(home, 'logs', 'runner-ios.out.log')}</string>`);
      expect(plist).toContain(`<string>${join(home, 'logs', 'runner-ios.err.log')}</string>`);
      expect(plist).toMatch(/<string>up<\/string>\n  <\/array>/);
      const linux = cliIo();
      expect(
        await runPostbox(['service', 'install', '--dry-run', '--platform', 'linux'], env, linux.io),
      ).toBe(0);
      const unit = linux.stdout();
      expectSystemdUnit(unit);
      for (const directive of [
        'Type=simple',
        'UMask=0077',
        'KillSignal=SIGTERM',
        'KillMode=mixed',
        'TimeoutStopSec=300',
        'Restart=on-failure',
        'RestartSec=5',
        `Environment="POSTBOX_HOME=${home}"`,
        'Environment="POSTBOX_COORDINATOR_URL=https://gw.example.test:8443"',
        `StandardOutput=append:${home}/logs/runner-ios.log`,
        `StandardError=append:${home}/logs/runner-ios.err.log`,
      ])
        expect(unit.split('\n')).toContain(directive);
      expect(unit).toContain('WantedBy=default.target');
      for (const secret of secrets)
        expect(`${plist}\n${unit}\n${mac.stderr()}\n${linux.stderr()}`).not.toContain(secret);
      // A dry run writes nothing and never drives the service manager.
      expect(existsSync(join(home, 'logs'))).toBe(false);
      expect(mac.execCalls).toEqual([]);
      expect(linux.execCalls).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['linux', 'darwin'] as const)(
    'runs install → status → uninstall for %s through --output-dir without touching the service manager',
    async (platform) => {
      const { home, env } = enrolledHome();
      const out = tmpDir('out');
      const io = cliIo();
      const serviceName = platform === 'linux' ? 'postbox-runner-ios' : 'app.postbox.runner.ios';
      const fileName = platform === 'linux' ? `${serviceName}.service` : `${serviceName}.plist`;
      const file = join(out, fileName);
      const run = (args: string[]) =>
        runPostbox(['service', ...args, '--platform', platform, '--json'], env, io.io);
      try {
        expect(await run(['install', '--output-dir', out])).toBe(0);
        const installed = obj(JSON.parse(io.stdout()));
        expect(installed).toMatchObject({
          platform,
          serviceName,
          filePath: file,
          scopeId: 'ios',
          coordinator: 'https://gw.example.test:8443',
          installed: true,
          started: false,
          dryRun: false,
        });
        const written = lstatSync(file);
        expect(written.isFile() && !written.isSymbolicLink()).toBe(true);
        expect(written.mode & 0o777).toBe(0o600);
        const content = readFileSync(file, 'utf8');
        expect(content).toContain(
          platform === 'linux'
            ? 'TimeoutStopSec=300'
            : '<key>ExitTimeOut</key>\n  <integer>300</integer>',
        );
        expect(content).toContain(
          platform === 'linux'
            ? 'UMask=0077'
            : '/Applications/Xcode.app/Contents/Developer/usr/bin',
        );
        expect(lstatSync(join(home, 'logs')).mode & 0o777).toBe(0o700);
        // status: installed, live daemon (this very process), enrolled capabilities, slot state.
        io.reset();
        expect(await run(['status', '--output-dir', out])).toBe(0);
        expect(obj(JSON.parse(io.stdout()))).toMatchObject({
          platform,
          serviceName,
          installed: true,
          unsafeServiceFile: false,
          active: true,
          pid: process.pid,
          draining: false,
          busySlots: 1,
          maxSlots: 2,
          provider: 'pi',
          slots: [{ kind: 'work', pulse: { phase: 'testing', summary: 'Running xcodebuild' } }],
          enrolled: true,
          scopeId: 'ios',
          repoScope: 'owner/repo',
          hostId: 'mac-mini',
          hostLabel: 'Mac Mini',
          roles: ['dev'],
          capabilities: ['macos', 'xcode'],
          coordinator: 'https://gw.example.test:8443',
        });
        for (const secret of secrets) expect(io.stdout()).not.toContain(secret);
        expect(obj(JSON.parse(io.stdout()))).not.toHaveProperty('runnerToken');
        // uninstall removes exactly that file.
        io.reset();
        expect(await run(['uninstall', '--output-dir', out])).toBe(0);
        expect(obj(JSON.parse(io.stdout()))).toEqual({
          platform,
          serviceName,
          filePath: file,
          removed: true,
          stopped: false,
          dryRun: false,
        });
        expect(existsSync(file)).toBe(false);
        // A custom directory is never driven through systemctl/launchctl.
        expect(io.execCalls).toEqual([]);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(out, { recursive: true, force: true });
      }
    },
  );
});
