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

describe('B4 readiness-aware placement gating, waits, wake-up, and recovery', () => {
  const synthCheck = 'synth.alpha-verify';
  const synthWorkCheck = 'synth.work-only';
  const synthReviewCheck = 'synth.review-only';
  const synthQaCheck = 'synth.qa-only';
  const synthMissingCheck = 'synth.unconfigured-pin';
  const synthCap = 'synth-rig';
  const synthProfileVersion = 'v1';
  const synthProfileDigest = hash('synth-alpha-profile-v1');
  const synthInputsDigest = hash('synth-alpha-inputs-v1');
  const synthWorkDigest = hash('synth-work-profile-v1');
  const synthWorkInputs = hash('synth-work-inputs-v1');
  const synthReviewDigest = hash('synth-review-profile-v1');
  const synthReviewInputs = hash('synth-review-inputs-v1');
  const synthQaDigest = hash('synth-qa-profile-v1');
  const synthQaInputs = hash('synth-qa-inputs-v1');
  const synthAltDigest = hash('synth-alpha-profile-v2');

  let probeSeq = 0;
  const offerFor = (
    clock: { now(): Date },
    overrides: Partial<{
      scopeId: string;
      checkId: string;
      profileVersion: string;
      profileDigest: string;
      inputsDigest: string;
      requiredCapabilities: string[];
      probedOffsetMs: number;
      ttlMs: number;
      probeDigest: string;
    }> = {},
  ) => {
    const nowMs = clock.now().getTime();
    const probedAtMs = nowMs + (overrides.probedOffsetMs ?? 0);
    const expiresAtMs = probedAtMs + (overrides.ttlMs ?? 20_000);
    return {
      scopeId: overrides.scopeId ?? 'scope',
      checkId: overrides.checkId ?? synthCheck,
      profileVersion: overrides.profileVersion ?? synthProfileVersion,
      profileDigest: overrides.profileDigest ?? synthProfileDigest,
      inputsDigest: overrides.inputsDigest ?? synthInputsDigest,
      requiredCapabilities: overrides.requiredCapabilities ?? [synthCap],
      probedAt: new Date(probedAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      probeDigest: overrides.probeDigest ?? hash(`b4-probe-${++probeSeq}`),
    };
  };

  async function b4Fixture(kind: 'memory' | 'sqlite', placement: Record<string, unknown>) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'b4-readiness-')));
    const checkout = join(root, 'checkout');
    const crewPath = join(checkout, '.postbox', 'crew.yaml');
    mkdirSync(join(checkout, '.postbox'), { recursive: true });
    writeFileSync(crewPath, yaml({ placement }));
    process.env.POSTBOX_SHARED_REPO_PATHS = `owner/repo=${checkout}`;
    let h: GitHubHarness;
    try {
      h = await githubHarness(kind);
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }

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

    const isolated = (id: string) => ({ ...workspace, id, isolation: 'isolated' as const });
    const devWs = isolated('ws-dev');
    const revWs = isolated('ws-rev');
    const qaAWs1 = isolated('ws-qa-a-1');
    const qaAWs2 = isolated('ws-qa-a-2');
    const qaBWs1 = isolated('ws-qa-b-1');
    const qaBWs2 = isolated('ws-qa-b-2');
    const qaAToken = 'fake-b4-qa-a';
    const qaBToken = 'fake-b4-qa-b';

    const [contributor, other] = [h.shared.credentials[1]!, h.shared.credentials[2]!];
    contributor.capabilities = ['linux', synthCap];
    contributor.maxConcurrent = 8;
    contributor.workspaces.push(devWs);
    other.capabilities = ['linux', synthCap, 'qa'];
    other.roles.push('qa');
    other.maxConcurrent = 4;
    other.workspaces.push(revWs);

    h.shared.credentials.push(
      {
        id: 'b4-qa-a',
        audience: 'shared-v1',
        tokenHash: hash(qaAToken),
        userId: 'user-qa-a',
        poolId: 'pool-qa-a',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['qa'],
        capabilities: [synthCap, 'qa'],
        workspaces: [qaAWs1, qaAWs2],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        id: 'b4-qa-b',
        audience: 'shared-v1',
        tokenHash: hash(qaBToken),
        userId: 'user-qa-b',
        poolId: 'pool-qa-b',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['qa'],
        capabilities: [synthCap, 'qa'],
        workspaces: [qaBWs1, qaBWs2],
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    );

    const integration = { headSha: '4'.repeat(40), treeSha: '5'.repeat(40) };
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
          number: 77,
          url: 'https://github.com/owner/repo/pull/77',
          headBranch: input.headBranch,
          baseBranch: input.baseBranch,
          headSha: input.headSha,
        };
        pullRequests[0] = pr;
        return pr;
      },
    };
    Object.assign(h.services.config.shared!.github!, extended);

    const call = async (
      operation: string,
      body: unknown,
      token: string | null = tokens.operator,
    ): Promise<Reply> => {
      const reply = await h.request(operation, body, token);
      return { status: reply.status, body: reply.body as Rec };
    };
    const put = async (
      operation: string,
      body: unknown,
      token: string | null = tokens.operator,
    ) => {
      const reply = await call(operation, body, token);
      if (reply.status !== 200)
        throw new Error(`${operation} -> ${reply.status} ${JSON.stringify(reply.body)}`);
      return reply.body;
    };

    await put('scope_put', {
      ...scopeInput(),
      eligibleLabel: 'postbox',
      allowedPoolIds: ['pool-a', 'pool-b', 'pool-qa-a', 'pool-qa-b'],
      maxConcurrent: 6,
    });
    await put(
      'grant_put',
      {
        ...grantInput(),
        roles: ['planner', 'worker', 'reviewer'],
        capabilities: ['linux', synthCap],
        workspaces: [workspace, devWs],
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
        capabilities: ['linux', synthCap, 'qa'],
        workspaces: [revWs],
        maxConcurrent: 4,
      },
      tokens.other,
    );
    await put(
      'grant_put',
      {
        ...grantInput('grant-qa-a'),
        poolId: 'pool-qa-a',
        roles: ['qa'],
        capabilities: [synthCap, 'qa'],
        workspaces: [qaAWs1, qaAWs2],
        maxConcurrent: 2,
      },
      qaAToken,
    );
    await put(
      'grant_put',
      {
        ...grantInput('grant-qa-b'),
        poolId: 'pool-qa-b',
        roles: ['qa'],
        capabilities: [synthCap, 'qa'],
        workspaces: [qaBWs1, qaBWs2],
        maxConcurrent: 2,
      },
      qaBToken,
    );

    let regs = 0;
    const register = async (token: string, input: Rec): Promise<Session> => {
      const body = await put(
        'host_register',
        { ...registerInput(`b4-reg-${++regs}`), ...input },
        token,
      );
      return { sessionId: String(body.sessionId), generation: Number(body.generation) };
    };
    const registerCall = (token: string, input: Rec) =>
      call('host_register', { ...registerInput(`b4-reg-${++regs}`), ...input }, token);
    const heartbeat = async (
      session: Session,
      token: string,
      activity: string,
      id: string,
      readiness?: unknown[],
    ) =>
      put(
        'heartbeat',
        {
          ...envelope(id),
          scopeId: 'scope',
          ...session,
          activity,
          ...(readiness !== undefined ? { readiness } : {}),
        },
        token,
      );

    let runId = '';
    const run = () => obj(h.store.getSharedRun(tenant, runId));
    const scopeRec = () => h.store.getSharedScope(tenant, 'scope')!;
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
    const inbox = async (
      session: Session,
      role: string,
      token: string,
      waitMs = 0,
    ): Promise<Delivery[]> => {
      const body = await put(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'b4-inbox',
          scopeId: 'scope',
          ...session,
          role,
          limit: 100,
          waitMs,
        },
        token,
      );
      return (body.deliveries as Delivery[]).filter((delivery) => delivery.runId === runId);
    };
    const claim = (session: Session, token: string, input: Rec) =>
      call('claim', { ...envelope(String(input.requestId)), runId, ...session, ...input }, token);
    const admit = async (labels: string[], title = 'Synthetic check run', body = 'Run checks.') => {
      h.parent.labels = labels.map((name) => ({ name }));
      h.parent.title = title;
      h.parent.body = body;
      const reply = await call('admit', {
        ...envelope('b4-admit'),
        scopeId: 'scope',
        parentIssueId: '30',
        parentIssueNumber: 1,
      });
      if (reply.status === 200) runId = String(reply.body.runId);
      return reply;
    };
    const plan = async (session: Session, token: string, tasks: Rec[]) => {
      const invitation = (await inbox(session, 'planner', token)).find(
        (d) => d.kind === 'planning_request',
      );
      expect(invitation, 'planner received no planning invitation').toBeDefined();
      const claimed = obj(
        await put(
          'claim',
          {
            ...envelope('b4-plan-claim'),
            runId,
            ...session,
            kind: 'planning',
            processInstanceId: 'proc-b4-plan',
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
            ...envelope('b4-plan'),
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
      );
    };
    const publish = async (id: string, assignment: Assignment) => {
      const reviewedSha = hash(`${runId}:${id}`).slice(0, 40);
      const dir = join(root, 'artifacts', id);
      mkdirSync(dir, { recursive: true });
      const sourceDigest = hash(reviewedSha);
      const evidence = canonicalCrewPayload({
        command: 'npm test',
        exitCode: 0,
        checks: (assignment.requiredChecks ?? []).map((name) => ({ name, status: 'pass' })),
        sourceDigest,
      });
      const evidenceDigest = hash(evidence);
      writeFileSync(join(dir, 'source'), reviewedSha);
      writeFileSync(join(dir, 'evidence'), evidence);
      files.set(`/${id}/source`, join(dir, 'source'));
      files.set(`/${id}/evidence`, join(dir, 'evidence'));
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
    const reviewedShas = new Map<string, string>();
    const completeAndShip = async (dev: Session, rev: Session, key: string, id: string) => {
      const { taskId } = taskLabels()[key]!;
      const workInv = (await inbox(dev, 'worker', tokens.contributor)).find(
        (d) => d.kind === 'work_available' && d.taskId === taskId,
      );
      expect(workInv, `${id}: no work invitation`).toBeDefined();
      const workReply = await claim(dev, tokens.contributor, {
        requestId: `claim-${id}`,
        kind: 'work',
        processInstanceId: `proc-w-${id}`,
        invitationMessageId: workInv!.messageId,
        taskId,
        expectedAttempt: workInv!.attempt,
      });
      expect(workReply.status, JSON.stringify(workReply.body)).toBe(200);
      const wa = assignmentOf(workReply.body);
      const published = await publish(id, wa);
      reviewedShas.set(taskId, published.reviewedSha);
      await put(
        'outcome',
        {
          ...envelope(`outcome-${id}`),
          runId,
          ...dev,
          taskId,
          assignmentId: wa.assignmentId,
          attempt: wa.attempt,
          token: wa.token,
          processInstanceId: wa.processInstanceId,
          outcome: 'completed',
          sourceDigest: published.sourceDigest,
          evidenceDigest: published.evidenceDigest,
          checks: published.checks,
          artifacts: published.artifacts,
        },
        tokens.contributor,
      );
      const revInv = (await inbox(rev, 'reviewer', tokens.other)).find(
        (d) => d.kind === 'review_available' && d.taskId === taskId,
      );
      expect(revInv, `${id}: no review invitation`).toBeDefined();
      const revReply = await claim(rev, tokens.other, {
        requestId: `rev-claim-${id}`,
        kind: 'review',
        processInstanceId: `proc-r-${id}`,
        invitationMessageId: revInv!.messageId,
        taskId,
        expectedAttempt: revInv!.attempt,
        expectedSourceDigest: revInv!.sourceDigest,
      });
      expect(revReply.status, JSON.stringify(revReply.body)).toBe(200);
      const ra = assignmentOf(revReply.body);
      const source = ra.artifacts.find((a) => a.kind === 'source')!;
      const evidence = ra.artifacts.find((a) => a.kind === 'evidence')!;
      expect(hash(await (await fetch(source.uri)).text())).toBe(source.digest);
      expect(hash(await (await fetch(evidence.uri)).text())).toBe(evidence.digest);
      await put(
        'review',
        {
          ...envelope(`review-${id}`),
          runId,
          ...rev,
          taskId,
          assignmentId: ra.assignmentId,
          attempt: ra.attempt,
          token: ra.token,
          processInstanceId: ra.processInstanceId,
          sourceDigest: ra.sourceDigest,
          evidenceDigest: hash(`verified-${source.digest}`),
          decision: 'SHIP',
          feedback: 'Verified source and checks',
        },
        tokens.other,
      );
    };
    const confirmPublication = () => {
      const now = h.clock.now().toISOString();
      const baseSha = '1'.repeat(40);
      h.store.transaction(() => {
        h.store.upsertRunGitState({
          crewRunId: runId,
          tenantId: tenant,
          baseBranch: 'main',
          baseSha,
          integrationBranch: `postbox/run-${runId}`,
          integrationSha: integration.headSha,
          updatedAt: now,
        });
        for (const { taskId } of Object.values(taskLabels()))
          h.store.upsertTaskAttemptGit({
            crewRunId: runId,
            tenantId: tenant,
            taskId,
            attempt: h.store.getTask(tenant, taskId)!.attempt,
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
    const dashboardComment = () =>
      h.comments
        .map((c) => String(c.body))
        .find((b) => b.startsWith(`<!-- postbox:${tenant}:${runId}:dashboard -->`)) ?? '';
    const qaClaimInput = (session: Session, invitation: Delivery, id: string) => ({
      ...envelope(id),
      runId,
      ...session,
      kind: 'qa',
      processInstanceId: `proc-qa-${id}`,
      invitationMessageId: invitation.messageId,
      expectedAttempt: invitation.attempt,
      expectedIntegrationSha: integration.headSha,
    });
    const qaVerdict = (session: Session, token: string, assignment: Assignment) =>
      h.app.inject({
        method: 'POST',
        url: '/v1/shared/qa/verdicts',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          ...envelope('b4-qa-report'),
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
          criteriaChecks: [{ criterion: 'check', passed: true, evidence: 'ok' }],
          commandEvidence: [{ command: 'synth', exitCode: 0, evidence: 'ok' }],
          findings: [],
        },
      });
    const close = async () => {
      try {
        artifacts.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          artifacts.close((error) => (error ? reject(error) : resolve())),
        );
      } finally {
        await h.close();
        rmSync(root, { recursive: true, force: true });
      }
    };

    return {
      h,
      crewPath,
      qaAToken,
      qaBToken,
      devWs,
      revWs,
      qaAWs1,
      qaAWs2,
      qaBWs1,
      qaBWs2,
      integration,
      call,
      put,
      register,
      registerCall,
      heartbeat,
      inbox,
      claim,
      admit,
      plan,
      completeAndShip,
      confirmPublication,
      reconcile,
      status,
      dashboardComment,
      qaClaimInput,
      qaVerdict,
      run,
      runId: () => runId,
      scopeRec,
      taskLabels,
      close,
    };
  }

  it.each(['memory', 'sqlite'] as const)(
    'gates QA readiness across inbox, claim, stale-at-claim, visible wait, and wakeup (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'synth-qa-only',
            match: { labels: ['synthetic-qa'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
        ],
      });
      try {
        const dev = await f.register(tokens.contributor, {
          hostId: 'host-dev',
          agentId: 'agent-dev',
          bootId: 'boot-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, f.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await f.register(tokens.other, {
          hostId: 'host-rev',
          agentId: 'agent-rev',
          bootId: 'boot-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
        });
        // QA-only check rule must NOT pin unrelated dev/review tasks.
        expect((await f.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await f.plan(
          dev,
          tokens.contributor,
          withIntegration([task('impl', 'Core work', 'Edit `src/app.ts`.')]),
        );
        await f.completeAndShip(dev, rev, 'impl', 'b4-impl');
        await f.completeAndShip(dev, rev, 'integration', 'b4-integration');
        f.confirmPublication();
        await f.reconcile('b4-to-qa');
        expect(f.run().qaState).toBe('in_qa');
        const initialQaAttempt = Number(f.run().qaAttempt);

        // host-b: legacy (missing readiness) advertising synth-rig + qa
        const hostBLegacy = await f.register(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id, f.qaBWs2.id],
          maxConcurrent: 1,
        });
        expect(await f.inbox(hostBLegacy, 'qa', f.qaBToken)).toEqual([]);

        // host-b: explicitly unready (empty readiness snapshot)
        const hostBEmpty = await f.register(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b-2',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id, f.qaBWs2.id],
          maxConcurrent: 1,
          readiness: [],
        });
        expect(await f.inbox(hostBEmpty, 'qa', f.qaBToken)).toEqual([]);

        // host-b: unauthorized/wrong-digest registration is rejected
        const wrongDigestReg = await f.registerCall(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b-bad',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { profileDigest: synthAltDigest })],
        });
        expect(wrongDigestReg.status).toBe(403);
        const reservedCapReg = await f.registerCall(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b-qa',
          roles: ['qa'],
          capabilities: [synthCap, 'qa'],
          workspaceIds: [f.qaBWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { requiredCapabilities: [synthCap, 'qa'] })],
        });
        expect(reservedCapReg.status).toBe(403);

        // host-a: ready with fresh approved offer -> sees invitation in inbox
        const hostA = await f.register(f.qaAToken, {
          hostId: 'host-a',
          agentId: 'agent-qa-a',
          bootId: 'boot-qa-a',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaAWs1.id, f.qaAWs2.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 20_000 })],
        });
        const hostAInvitations = await f.inbox(hostA, 'qa', f.qaAToken);
        const qaInv = hostAInvitations.find((d) => d.kind === 'qa_available');
        expect(qaInv).toBeDefined();

        // Direct claim by unready host-b is rejected FORBIDDEN without burning qaAttempt.
        const rejectedB = await f.claim(
          hostBEmpty,
          f.qaBToken,
          f.qaClaimInput(hostBEmpty, qaInv!, 'b4-claim-unready-b'),
        );
        expect(rejectedB.status).toBe(403);
        expect(Number(f.run().qaAttempt)).toBe(initialQaAttempt);

        // Narrowed grant authority: host-b registered ready while authorized, then grant drops synthCap.
        f.h.clock.advanceMs(1_000);
        const hostBReadyThenNarrowed = await f.register(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b-3',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id, f.qaBWs2.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 20_000 })],
        });
        expect(
          (await f.inbox(hostBReadyThenNarrowed, 'qa', f.qaBToken)).some(
            (d) => d.kind === 'qa_available',
          ),
        ).toBe(true);
        const grantB = f.h.store.getSharedGrant(tenant, 'scope', 'pool-qa-b')!;
        await f.put(
          'grant_put',
          {
            ...grantInput('grant-b-narrow'),
            poolId: 'pool-qa-b',
            expectedRevision: grantB.revision,
            roles: ['qa'],
            capabilities: ['qa'],
            workspaces: [f.qaBWs1, f.qaBWs2],
            maxConcurrent: 2,
          },
          f.qaBToken,
        );
        const narrowedInbox = await f.call(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'b4-inbox-narrowed',
            scopeId: 'scope',
            ...hostBReadyThenNarrowed,
            role: 'qa',
            limit: 100,
            waitMs: 0,
          },
          f.qaBToken,
        );
        expect(narrowedInbox.status).toBe(403);
        const rejectedNarrowed = await f.claim(
          hostBReadyThenNarrowed,
          f.qaBToken,
          f.qaClaimInput(hostBReadyThenNarrowed, qaInv!, 'b4-claim-narrowed-b'),
        );
        expect(rejectedNarrowed.status).toBe(403);
        expect(Number(f.run().qaAttempt)).toBe(initialQaAttempt);

        // Restore pool-qa-b grant and verify admission-pinned digest mismatch rejects host-b even with valid v2 scope offer.
        const grantBNarrowed = f.h.store.getSharedGrant(tenant, 'scope', 'pool-qa-b')!;
        await f.put(
          'grant_put',
          {
            ...grantInput('grant-b-restore'),
            poolId: 'pool-qa-b',
            expectedRevision: grantBNarrowed.revision,
            roles: ['qa'],
            capabilities: [synthCap, 'qa'],
            workspaces: [f.qaBWs1, f.qaBWs2],
            maxConcurrent: 2,
          },
          f.qaBToken,
        );
        const origCrewYaml = readFileSync(f.crewPath, 'utf8');
        writeFileSync(
          f.crewPath,
          yaml({
            placement: {
              policyVersion: 'v2',
              checks: {
                [synthCheck]: {
                  profileVersion: synthProfileVersion,
                  profileDigest: synthAltDigest,
                  inputsDigest: synthInputsDigest,
                  requiredCapabilities: [synthCap],
                },
              },
              rules: [
                {
                  id: 'synth-qa-only',
                  match: { labels: ['synthetic-qa'], roles: ['qa'] },
                  requireChecks: [synthCheck],
                },
              ],
            },
          }),
        );
        f.h.clock.advanceMs(1_000);
        const hostBWrongPinned = await f.register(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b-v2',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id, f.qaBWs2.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { profileDigest: synthAltDigest, ttlMs: 30_000 })],
        });
        writeFileSync(f.crewPath, origCrewYaml);
        expect(await f.inbox(hostBWrongPinned, 'qa', f.qaBToken)).toEqual([]);
        const rejectedPinnedMismatch = await f.claim(
          hostBWrongPinned,
          f.qaBToken,
          f.qaClaimInput(hostBWrongPinned, qaInv!, 'b4-claim-pinned-mismatch'),
        );
        expect(rejectedPinnedMismatch.status).toBe(403);
        expect(Number(f.run().qaAttempt)).toBe(initialQaAttempt);

        // Stale-at-claim: host-a saw invitation while fresh; offer expires (25s > 20s) while session stays live (60s).
        f.h.clock.advanceMs(25_000);
        const staleClaim = await f.claim(
          hostA,
          f.qaAToken,
          f.qaClaimInput(hostA, qaInv!, 'b4-claim-stale-a'),
        );
        expect(staleClaim.status).toBe(403);
        expect(Number(f.run().qaAttempt)).toBe(initialQaAttempt);
        expect(await f.inbox(hostA, 'qa', f.qaAToken)).toEqual([]);

        // Visible wait surfaced by SharedService wait diagnostics and dashboard comment (zero attempt burn).
        const waits = f.h.services.shared!.verificationReadinessWaits(
          f.run() as never,
          f.scopeRec(),
        );
        expect(waits).toMatchObject([
          {
            label: 'QA',
            stage: 'qa',
            status: 'waiting_unavailable',
            requiredChecks: [synthCheck],
            missingChecks: [synthCheck],
            unconfiguredChecks: [],
          },
        ]);
        await f.reconcile('b4-wait-visible');
        const waitDashboard = f.dashboardComment();
        expect(waitDashboard.split('\n')).toContain(
          '- QA — Waiting on verification-ready host (1 missing required check)',
        );
        expect(waitDashboard).not.toContain(synthCheck);
        expect(waitDashboard).not.toContain('synth\\.alpha-verify');
        expect(waitDashboard).not.toMatch(/synth\\?\.alpha-verify/);

        // Healthy return via heartbeat automatically signals wakeup and resumes eligibility.
        const waitStartedAt = Date.now();
        const longPoll = f.inbox(hostA, 'qa', f.qaAToken, 5_000);
        await new Promise((resolve) => setTimeout(resolve, 40));
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(hostA, f.qaAToken, 'idle', 'b4-hb-ready-a', [
          offerFor(f.h.clock, { ttlMs: 30_000 }),
        ]);
        const wokenDeliveries = await longPoll;
        expect(Date.now() - waitStartedAt).toBeLessThan(3_000);
        const wokenQa = wokenDeliveries.find((d) => d.kind === 'qa_available');
        expect(wokenQa).toBeDefined();
        expect(
          f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
        ).toEqual([]);

        // Healthy host-a claims cleanly.
        const claimedQa = await f.claim(
          hostA,
          f.qaAToken,
          f.qaClaimInput(hostA, wokenQa!, 'b4-claim-ready-a'),
        );
        expect(claimedQa.status, JSON.stringify(claimedQa.body)).toBe(200);
        const qaAssignment = assignmentOf(claimedQa.body);

        // Readiness alone NEVER produces passing verification verdicts (B1b gate stays closed).
        const passRes = await f.qaVerdict(hostA, f.qaAToken, qaAssignment);
        expect(passRes.statusCode).toBeGreaterThanOrEqual(400);
        expect(f.run().qaState).not.toBe('passed');
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'distinguishes unconfigured mandatory check and fails closed with zero attempt burn (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'unconfigured-qa',
            match: { labels: ['unconfigured-qa'], roles: ['qa'] },
            requireChecks: [synthMissingCheck],
          },
        ],
      });
      try {
        const dev = await f.register(tokens.contributor, {
          hostId: 'host-dev',
          agentId: 'agent-dev',
          bootId: 'boot-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, f.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await f.register(tokens.other, {
          hostId: 'host-rev',
          agentId: 'agent-rev',
          bootId: 'boot-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
        });
        expect((await f.admit(['postbox', 'unconfigured-qa'])).status).toBe(200);
        await f.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'Work', 'Edit `src/x.ts`.')]),
        );
        await f.completeAndShip(dev, rev, 't1', 'u-t1');
        await f.completeAndShip(dev, rev, 'integration', 'u-int');
        f.confirmPublication();
        await f.reconcile('u-to-qa');
        const qaAttempt = Number(f.run().qaAttempt);

        const hostA = await f.register(f.qaAToken, {
          hostId: 'host-a',
          agentId: 'agent-qa-a',
          bootId: 'boot-qa-a',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaAWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });
        expect(await f.inbox(hostA, 'qa', f.qaAToken)).toEqual([]);
        const waits = f.h.services.shared!.verificationReadinessWaits(
          f.run() as never,
          f.scopeRec(),
        );
        expect(waits).toMatchObject([
          {
            label: 'QA',
            stage: 'qa',
            status: 'unconfigured_mandatory_check',
            unconfiguredChecks: [synthMissingCheck],
          },
        ]);
        await f.reconcile('u-dashboard');
        const unconfiguredDashboard = f.dashboardComment();
        expect(unconfiguredDashboard.split('\n')).toContain(
          '- QA — Waiting on approved verification check configuration (1 unconfigured check)',
        );
        expect(unconfiguredDashboard).not.toContain(synthMissingCheck);
        expect(unconfiguredDashboard).not.toContain('synth\\.unconfigured-pin');
        expect(unconfiguredDashboard).not.toMatch(/synth\\?\.unconfigured-pin/);
        const qaInvId = (
          f.run().coordination as {
            invitations: Array<{ kind: string; messageId: string; attempt: number }>;
          }
        ).invitations.find((i) => i.kind === 'qa')!;
        const claimReply = await f.claim(hostA, f.qaAToken, {
          ...envelope('u-claim'),
          runId: f.runId(),
          ...hostA,
          kind: 'qa',
          processInstanceId: 'proc-u-qa',
          invitationMessageId: qaInvId.messageId,
          expectedAttempt: qaInvId.attempt,
          expectedIntegrationSha: f.integration.headSha,
        });
        expect(claimReply.status).toBe(403);
        expect(Number(f.run().qaAttempt)).toBe(qaAttempt);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it('keeps stage checks separated without unioning checks across stages', async () => {
    const f = await b4Fixture('memory', {
      policyVersion: 'v1',
      checks: {
        [synthWorkCheck]: {
          profileVersion: 'v1',
          profileDigest: synthWorkDigest,
          inputsDigest: synthWorkInputs,
          requiredCapabilities: [synthCap],
        },
        [synthReviewCheck]: {
          profileVersion: 'v1',
          profileDigest: synthReviewDigest,
          inputsDigest: synthReviewInputs,
          requiredCapabilities: [synthCap],
        },
        [synthQaCheck]: {
          profileVersion: 'v1',
          profileDigest: synthQaDigest,
          inputsDigest: synthQaInputs,
          requiredCapabilities: [synthCap],
        },
      },
      rules: [
        {
          id: 'work-rule',
          match: { labels: ['staged'], roles: ['dev'] },
          requireChecks: [synthWorkCheck],
        },
        {
          id: 'review-rule',
          match: { labels: ['staged'], roles: ['reviewer'] },
          requireChecks: [synthReviewCheck],
        },
        {
          id: 'qa-rule',
          match: { labels: ['staged'], roles: ['qa'] },
          requireChecks: [synthQaCheck],
        },
      ],
    });
    try {
      const planner = await f.register(tokens.contributor, {
        hostId: 'host-plan',
        agentId: 'agent-plan',
        bootId: 'boot-plan',
        roles: ['planner'],
        capabilities: ['linux'],
        workspaceIds: [workspace.id],
        maxConcurrent: 1,
      });
      // Worker only offers synth.work-only (NOT review or qa checks)
      const worker = await f.register(tokens.contributor, {
        hostId: 'host-work',
        agentId: 'agent-work',
        bootId: 'boot-work',
        roles: ['worker'],
        protocolCapabilities: ['verification-jobs-v1'],
        capabilities: ['linux', synthCap],
        workspaceIds: [f.devWs.id],
        maxConcurrent: 2,
        readiness: [
          offerFor(f.h.clock, {
            checkId: synthWorkCheck,
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            ttlMs: 30_000,
          }),
        ],
      });
      // QA host only offers synth.qa-only (NOT work or review checks)
      const qaOnly = await f.register(f.qaAToken, {
        hostId: 'host-qa-only',
        agentId: 'agent-qa-only',
        bootId: 'boot-qa-only',
        roles: ['qa'],
        capabilities: [synthCap],
        workspaceIds: [f.qaAWs1.id],
        maxConcurrent: 1,
        readiness: [
          offerFor(f.h.clock, {
            checkId: synthQaCheck,
            profileDigest: synthQaDigest,
            inputsDigest: synthQaInputs,
            ttlMs: 30_000,
          }),
        ],
      });
      expect((await f.admit(['postbox', 'staged'])).status).toBe(200);
      await f.plan(
        planner,
        tokens.contributor,
        withIntegration([task('t1', 'Staged', 'Edit `src/s.ts`.')]),
      );

      // Worker with ONLY work check MUST see and claim the work task (never unioned with review/qa).
      const workInv = (await f.inbox(worker, 'worker', tokens.contributor)).find(
        (d) => d.kind === 'work_available' && d.taskId === f.taskLabels().t1!.taskId,
      );
      expect(workInv).toBeDefined();
      const workClaim = await f.claim(worker, tokens.contributor, {
        requestId: 'staged-work-claim',
        kind: 'work',
        processInstanceId: 'proc-staged-work',
        invitationMessageId: workInv!.messageId,
        taskId: workInv!.taskId,
        expectedAttempt: workInv!.attempt,
      });
      expect(workClaim.status, JSON.stringify(workClaim.body)).toBe(200);
      expect(
        f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
      ).toEqual([]);
      // QA host holding only synth.qa-only must NOT see work task.
      expect(await f.inbox(qaOnly, 'qa', f.qaAToken)).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it.each(['memory', 'sqlite'] as const)(
    'applies common readiness eligibility to recover replacementWorkspaceId and preserves pins (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'synth-qa-recover',
            match: { labels: ['synthetic-qa'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
        ],
      });
      try {
        const dev = await f.register(tokens.contributor, {
          hostId: 'host-dev',
          agentId: 'agent-dev',
          bootId: 'boot-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, f.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await f.register(tokens.other, {
          hostId: 'host-rev',
          agentId: 'agent-rev',
          bootId: 'boot-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
        });
        expect((await f.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await f.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'Work', 'Edit `src/r.ts`.')]),
        );
        await f.completeAndShip(dev, rev, 't1', 'r-t1');
        await f.completeAndShip(dev, rev, 'integration', 'r-int');
        f.confirmPublication();
        await f.reconcile('r-to-qa');

        const hostA = await f.register(f.qaAToken, {
          hostId: 'host-a',
          agentId: 'agent-qa-a',
          bootId: 'boot-qa-a',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaAWs1.id, f.qaAWs2.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });
        const hostBUnready = await f.register(f.qaBToken, {
          hostId: 'host-b',
          agentId: 'agent-qa-b',
          bootId: 'boot-qa-b',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id, f.qaBWs2.id],
          maxConcurrent: 1,
          readiness: [],
        });

        const qaInv = (await f.inbox(hostA, 'qa', f.qaAToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        const claimed = await f.claim(hostA, f.qaAToken, f.qaClaimInput(hostA, qaInv, 'r-claim-a'));
        expect(claimed.status).toBe(200);
        const qaAssign = assignmentOf(claimed.body);
        const statusNow = obj(await f.status());
        const lease = (statusNow.leases as Rec[]).find(
          (l) => l.assignmentId === qaAssign.assignmentId,
        )!;

        // Recovering to unready pool-qa-b's workspace MUST fail closed (403).
        const badRecover = await f.call('recover', {
          ...envelope('r-recover-bad'),
          runId: f.runId(),
          assignmentId: qaAssign.assignmentId,
          expectedRevision: statusNow.revision,
          expectedLeaseRevision: lease.leaseRevision,
          proofKind: 'isolated_workspace',
          proofEvidenceDigest: hash('stop-proof-bad'),
          note: 'attempt isolated replacement onto unready pool',
          replacementWorkspaceId: f.qaBWs1.id,
        });
        expect(badRecover.status).toBe(403);
        expect(hostBUnready.sessionId).toBeTruthy();

        // Original live assignment remains untouched and NOT evicted.
        const stillLive = obj(await f.status());
        const sameLease = (stillLive.leases as Rec[]).find(
          (l) => l.assignmentId === qaAssign.assignmentId,
        )!;
        expect(sameLease.state).toBe('active');

        // Recovering to ready pool-qa-a's isolated replacement workspace succeeds and pins the workspace.
        const goodRecover = await f.call('recover', {
          ...envelope('r-recover-good'),
          runId: f.runId(),
          assignmentId: qaAssign.assignmentId,
          expectedRevision: stillLive.revision,
          expectedLeaseRevision: sameLease.leaseRevision,
          proofKind: 'isolated_workspace',
          proofEvidenceDigest: hash('stop-proof-good'),
          note: 'isolated replacement onto ready pool',
          replacementWorkspaceId: f.qaAWs2.id,
        });
        expect(goodRecover.status, JSON.stringify(goodRecover.body)).toBe(200);

        // Ready host-a can claim again under the pinned replacement workspace.
        const recoveredInv = (await f.inbox(hostA, 'qa', f.qaAToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        expect(recoveredInv).toBeDefined();
        const reClaim = await f.claim(
          hostA,
          f.qaAToken,
          f.qaClaimInput(hostA, recoveredInv, 'r-reclaim-a'),
        );
        expect(reClaim.status, JSON.stringify(reClaim.body)).toBe(200);
        expect(reClaim.body.workspaceId).toBe(f.qaAWs2.id);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'gates selectedMemberId in change_amend and recover using the common readiness evaluator (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthWorkCheck]: {
            profileVersion: 'v1',
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'synth-work-check',
            match: { labels: ['work-ready'], roles: ['dev'] },
            requireChecks: [synthWorkCheck],
          },
        ],
      });
      try {
        const planner = await f.register(tokens.contributor, {
          hostId: 'host-plan',
          agentId: 'agent-plan',
          bootId: 'boot-plan',
          roles: ['planner'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id],
          maxConcurrent: 1,
        });
        const worker = await f.register(tokens.contributor, {
          hostId: 'host-work',
          agentId: 'agent-work',
          bootId: 'boot-work',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.devWs.id],
          maxConcurrent: 2,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 30_000,
            }),
          ],
        });
        expect((await f.admit(['postbox', 'work-ready'])).status).toBe(200);
        const planInv = (await f.inbox(planner, 'planner', tokens.contributor)).find(
          (d) => d.kind === 'planning_request',
        )!;
        const planClaim = obj(
          await f.put(
            'claim',
            {
              ...envelope('sm-plan-claim'),
              runId: f.runId(),
              ...planner,
              kind: 'planning',
              processInstanceId: 'proc-sm-plan',
              invitationMessageId: planInv.messageId,
              expectedPlanningAttempt: planInv.planningAttempt,
              designReviewReceiptId: 'design',
            },
            tokens.contributor,
          ),
        );
        const design = obj(planClaim.designAuthorization);
        const status0 = obj(await f.status());
        await f.put(
          'plan',
          {
            ...envelope('sm-plan'),
            runId: f.runId(),
            ...planner,
            assignmentId: planClaim.assignmentId,
            token: planClaim.token,
            processInstanceId: planClaim.processInstanceId,
            planningAttempt: planClaim.planningAttempt,
            expectedRevision: status0.revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: withIntegration([task('t1', 'First task', 'Edit \`src/one.ts\`.')]),
          },
          tokens.contributor,
        );
        const t1Id = f.taskLabels().t1!.taskId;
        const workInv = (await f.inbox(worker, 'worker', tokens.contributor)).find(
          (d) => d.kind === 'work_available' && d.taskId === t1Id,
        )!;
        const workClaim = await f.claim(worker, tokens.contributor, {
          requestId: 'sm-work-claim',
          kind: 'work',
          processInstanceId: 'proc-sm-work',
          invitationMessageId: workInv.messageId,
          taskId: t1Id,
          expectedAttempt: workInv.attempt,
        });
        expect(workClaim.status).toBe(200);
        const wa = assignmentOf(workClaim.body);
        const workerMemberId = String(workClaim.body.memberId);

        // Release current work assignment via operator recovery so change_request can proceed.
        const statusPreCr = obj(await f.status());
        const t1Lease = (statusPreCr.leases as Rec[]).find(
          (l) => l.assignmentId === wa.assignmentId,
        )!;
        await f.put('recover', {
          ...envelope('sm-release-t1'),
          runId: f.runId(),
          assignmentId: wa.assignmentId,
          expectedRevision: statusPreCr.revision,
          expectedLeaseRevision: t1Lease.leaseRevision,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('sm-release-t1'),
          note: 'release before requesting follow-up change',
        });

        const cr = obj(
          await f.put(
            'change_request',
            {
              ...envelope('sm-cr'),
              runId: f.runId(),
              blocker: {
                classification: 'in_scope_prerequisite',
                reason: 'Need a follow-up task pinned to this worker',
                affectedTaskIds: [t1Id],
                evidenceDigest: hash('sm-cr-evidence'),
              },
            },
            tokens.operator,
          ),
        );

        // Withdraw worker readiness -> change_amend with selectedMemberId MUST be rejected (403).
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'working', 'sm-hb-withdraw', []);
        const statusBeforeAmend = obj(await f.status());
        const badAmend = await f.call(
          'change_amend',
          {
            ...envelope('sm-amend-bad'),
            runId: f.runId(),
            ...planner,
            assignmentId: planClaim.assignmentId,
            token: planClaim.token,
            processInstanceId: planClaim.processInstanceId,
            planningAttempt: planClaim.planningAttempt,
            changeRequestId: String(cr.requestId),
            expectedRevision: statusBeforeAmend.revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            newTasks: [
              task('t2', 'Pinned follow-up', 'Edit `src/two.ts`.', {
                selectedMemberId: workerMemberId,
              }),
            ],
            addDependencies: [{ taskId: t1Id, dependsOn: ['t2'] }],
          },
          tokens.contributor,
        );
        expect(badAmend.status).toBe(403);

        // Restore worker readiness -> change_amend with selectedMemberId succeeds (200).
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'working', 'sm-hb-ready', [
          offerFor(f.h.clock, {
            checkId: synthWorkCheck,
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            ttlMs: 30_000,
          }),
        ]);
        const goodAmend = await f.call(
          'change_amend',
          {
            ...envelope('sm-amend-good'),
            runId: f.runId(),
            ...planner,
            assignmentId: planClaim.assignmentId,
            token: planClaim.token,
            processInstanceId: planClaim.processInstanceId,
            planningAttempt: planClaim.planningAttempt,
            changeRequestId: String(cr.requestId),
            expectedRevision: statusBeforeAmend.revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            newTasks: [
              task('t2', 'Pinned follow-up', 'Edit `src/two.ts`.', {
                selectedMemberId: workerMemberId,
              }),
            ],
            addDependencies: [{ taskId: t1Id, dependsOn: ['t2'] }],
          },
          tokens.contributor,
        );
        expect(goodAmend.status, JSON.stringify(goodAmend.body)).toBe(200);

        // Claim pinned task t2, withdraw readiness, verify recover rejects (403) without evicting live owner.
        const t2Id = f.taskLabels().t2!.taskId;
        const t2Inv = (await f.inbox(worker, 'worker', tokens.contributor)).find(
          (d) => d.kind === 'work_available' && d.taskId === t2Id,
        )!;
        expect(t2Inv).toBeDefined();
        const t2Claim = await f.claim(worker, tokens.contributor, {
          requestId: 'sm-t2-claim',
          kind: 'work',
          processInstanceId: 'proc-sm-t2',
          invitationMessageId: t2Inv.messageId,
          taskId: t2Id,
          expectedAttempt: t2Inv.attempt,
        });
        expect(t2Claim.status).toBe(200);
        const t2Assign = assignmentOf(t2Claim.body);
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'working', 'sm-hb-withdraw-2', []);
        const statusBeforeRecover = obj(await f.status());
        const t2Lease = (statusBeforeRecover.leases as Rec[]).find(
          (l) => l.assignmentId === t2Assign.assignmentId,
        )!;
        const badRecover = await f.call('recover', {
          ...envelope('sm-recover-bad'),
          runId: f.runId(),
          assignmentId: t2Assign.assignmentId,
          expectedRevision: statusBeforeRecover.revision,
          expectedLeaseRevision: t2Lease.leaseRevision,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('sm-stop-bad'),
          note: 'attempt recovery while selected member lacks readiness',
        });
        expect(badRecover.status).toBe(403);
        const afterBadRecover = obj(await f.status());
        expect(
          (afterBadRecover.leases as Rec[]).find((l) => l.assignmentId === t2Assign.assignmentId)!
            .state,
        ).toBe('active');
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'working', 'sm-hb-ready-2', [
          offerFor(f.h.clock, {
            checkId: synthWorkCheck,
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            ttlMs: 30_000,
          }),
        ]);
        const goodRecover = await f.call('recover', {
          ...envelope('sm-recover-good'),
          runId: f.runId(),
          assignmentId: t2Assign.assignmentId,
          expectedRevision: afterBadRecover.revision,
          expectedLeaseRevision: t2Lease.leaseRevision,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('sm-stop-good'),
          note: 'recovery while selected member is ready',
        });
        expect(goodRecover.status, JSON.stringify(goodRecover.body)).toBe(200);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'gates planning stage checks from admission labels/paths across waits, inbox, claim, and recovery (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'pm-gated',
            match: { labels: ['gated-pm'], roles: ['pm'] },
            requireChecks: [synthCheck],
          },
          {
            id: 'pm-unconfigured',
            match: { labels: ['unconfigured-pm'], roles: ['pm'] },
            requireChecks: [synthMissingCheck],
          },
        ],
      });
      try {
        const planner = await f.register(tokens.contributor, {
          hostId: 'host-pm-gated',
          agentId: 'agent-pm-gated',
          bootId: 'boot-pm-gated',
          roles: ['planner'],
          capabilities: ['linux', synthCap],
          workspaceIds: [workspace.id],
          maxConcurrent: 1,
        });
        expect((await f.admit(['postbox', 'gated-pm'])).status).toBe(200);
        const gatedRunId = f.runId();
        const planAttempt = Number(f.run().planningAttempt);

        // Unready planner sees no planning_request and direct claim is rejected with zero state mutation.
        expect(await f.inbox(planner, 'planner', tokens.contributor)).toEqual([]);
        const waits = f.h.services.shared!.verificationReadinessWaits(
          f.run() as never,
          f.scopeRec(),
        );
        expect(waits).toMatchObject([
          {
            label: 'Planning',
            stage: 'planning',
            status: 'waiting_unavailable',
            requiredChecks: [synthCheck],
            missingChecks: [synthCheck],
            unconfiguredChecks: [],
          },
        ]);
        const planInv = (
          f.run().coordination as {
            invitations: Array<{ kind: string; messageId: string; planningAttempt: number }>;
          }
        ).invitations.find((i) => i.kind === 'planning')!;
        const unreadyClaim = await f.claim(planner, tokens.contributor, {
          requestId: 'pm-claim-unready',
          kind: 'planning',
          processInstanceId: 'proc-pm-unready',
          invitationMessageId: planInv.messageId,
          expectedPlanningAttempt: planInv.planningAttempt,
          designReviewReceiptId: 'design',
        });
        expect(unreadyClaim.status).toBe(403);
        expect(f.run().planningState).toBe('queued');
        expect(Number(f.run().planningAttempt)).toBe(planAttempt);

        // Fresh readiness unlocks inbox, then expiring before claim fails stale-at-claim without mutating state.
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(planner, tokens.contributor, 'idle', 'pm-hb-ready', [
          offerFor(f.h.clock, { ttlMs: 10_000 }),
        ]);
        expect(
          f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
        ).toEqual([]);
        const readyInv = (await f.inbox(planner, 'planner', tokens.contributor)).find(
          (d) => d.kind === 'planning_request',
        );
        expect(readyInv).toBeDefined();
        f.h.clock.advanceMs(11_000);
        const staleClaim = await f.claim(planner, tokens.contributor, {
          requestId: 'pm-claim-stale',
          kind: 'planning',
          processInstanceId: 'proc-pm-stale',
          invitationMessageId: readyInv!.messageId,
          expectedPlanningAttempt: readyInv!.planningAttempt,
          designReviewReceiptId: 'design',
        });
        expect(staleClaim.status).toBe(403);
        expect(f.run().planningState).toBe('queued');

        // Fresh readiness again allows claim (200) and commits the plan.
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(planner, tokens.contributor, 'idle', 'pm-hb-ready-2', [
          offerFor(f.h.clock, { ttlMs: 30_000 }),
        ]);
        const freshClaim = await f.claim(planner, tokens.contributor, {
          requestId: 'pm-claim-fresh',
          kind: 'planning',
          processInstanceId: 'proc-pm-fresh',
          invitationMessageId: readyInv!.messageId,
          expectedPlanningAttempt: readyInv!.planningAttempt,
          designReviewReceiptId: 'design',
        });
        expect(freshClaim.status, JSON.stringify(freshClaim.body)).toBe(200);
        expect(f.runId()).toBe(gatedRunId);

        // Unconfigured mandatory PM check fails closed with unconfigured_mandatory_check wait.
        const fUnconf = await b4Fixture(kind, {
          policyVersion: 'v1',
          checks: {
            [synthCheck]: {
              profileVersion: synthProfileVersion,
              profileDigest: synthProfileDigest,
              inputsDigest: synthInputsDigest,
              requiredCapabilities: [synthCap],
            },
          },
          rules: [
            {
              id: 'pm-unconfigured',
              match: { labels: ['unconfigured-pm'], roles: ['pm'] },
              requireChecks: [synthMissingCheck],
            },
          ],
        });
        try {
          const uPlanner = await fUnconf.register(tokens.contributor, {
            hostId: 'host-pm-u',
            agentId: 'agent-pm-u',
            bootId: 'boot-pm-u',
            roles: ['planner'],
            capabilities: ['linux', synthCap],
            workspaceIds: [workspace.id],
            maxConcurrent: 1,
            readiness: [offerFor(fUnconf.h.clock, { ttlMs: 30_000 })],
          });
          expect((await fUnconf.admit(['postbox', 'unconfigured-pm'])).status).toBe(200);
          expect(await fUnconf.inbox(uPlanner, 'planner', tokens.contributor)).toEqual([]);
          expect(
            fUnconf.h.services.shared!.verificationReadinessWaits(
              fUnconf.run() as never,
              fUnconf.scopeRec(),
            ),
          ).toMatchObject([
            {
              label: 'Planning',
              stage: 'planning',
              status: 'unconfigured_mandatory_check',
              unconfiguredChecks: [synthMissingCheck],
            },
          ]);
          const uPlanInv = (
            fUnconf.run().coordination as {
              invitations: Array<{ kind: string; messageId: string; planningAttempt: number }>;
            }
          ).invitations.find((i) => i.kind === 'planning')!;
          expect(
            (
              await fUnconf.claim(uPlanner, tokens.contributor, {
                requestId: 'pm-claim-unconf',
                kind: 'planning',
                processInstanceId: 'proc-pm-unconf',
                invitationMessageId: uPlanInv.messageId,
                expectedPlanningAttempt: uPlanInv.planningAttempt,
                designReviewReceiptId: 'design',
              })
            ).status,
          ).toBe(403);
          expect(fUnconf.run().planningState).toBe('queued');
        } finally {
          await fUnconf.close();
        }

        // Non-matching labels leave planning unrestricted.
        const fPlain = await b4Fixture(kind, {
          policyVersion: 'v1',
          checks: {
            [synthCheck]: {
              profileVersion: synthProfileVersion,
              profileDigest: synthProfileDigest,
              inputsDigest: synthInputsDigest,
              requiredCapabilities: [synthCap],
            },
          },
          rules: [
            {
              id: 'pm-gated',
              match: { labels: ['gated-pm'], roles: ['pm'] },
              requireChecks: [synthCheck],
            },
          ],
        });
        try {
          const pPlanner = await fPlain.register(tokens.contributor, {
            hostId: 'host-pm-plain',
            agentId: 'agent-pm-plain',
            bootId: 'boot-pm-plain',
            roles: ['planner'],
            capabilities: ['linux'],
            workspaceIds: [workspace.id],
            maxConcurrent: 1,
          });
          expect((await fPlain.admit(['postbox'])).status).toBe(200);
          expect(
            fPlain.h.services.shared!.verificationReadinessWaits(
              fPlain.run() as never,
              fPlain.scopeRec(),
            ),
          ).toEqual([]);
          const pInv = (await fPlain.inbox(pPlanner, 'planner', tokens.contributor)).find(
            (d) => d.kind === 'planning_request',
          );
          expect(pInv).toBeDefined();
          expect(
            (
              await fPlain.claim(pPlanner, tokens.contributor, {
                requestId: 'pm-claim-plain',
                kind: 'planning',
                processInstanceId: 'proc-pm-plain',
                invitationMessageId: pInv!.messageId,
                expectedPlanningAttempt: pInv!.planningAttempt,
                designReviewReceiptId: 'design',
              })
            ).status,
          ).toBe(200);
        } finally {
          await fPlain.close();
        }
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'rejects recover and waits for sessions that fail currentSession/profile grant workspace checks (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
          [synthWorkCheck]: {
            profileVersion: 'v1',
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'synth-qa-grant',
            match: { labels: ['synthetic-qa'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
          {
            id: 'synth-work-grant',
            match: { labels: ['work-grant'], roles: ['dev'] },
            requireChecks: [synthWorkCheck],
          },
        ],
      });
      try {
        const dev = await f.register(tokens.contributor, {
          hostId: 'host-dev-g',
          agentId: 'agent-dev-g',
          bootId: 'boot-dev-g',
          roles: ['planner', 'worker'],
          capabilities: ['linux', synthCap],
          workspaceIds: [workspace.id, f.devWs.id],
          maxConcurrent: 2,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 30_000,
            }),
          ],
        });
        const rev = await f.register(tokens.other, {
          hostId: 'host-rev-g',
          agentId: 'agent-rev-g',
          bootId: 'boot-rev-g',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
        });
        const hostA = await f.register(f.qaAToken, {
          hostId: 'host-qa-a-g',
          agentId: 'agent-qa-a-g',
          bootId: 'boot-qa-a-g',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaAWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });
        const hostB = await f.register(f.qaBToken, {
          hostId: 'host-qa-b-g',
          agentId: 'agent-qa-b-g',
          bootId: 'boot-qa-b-g',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id, f.qaBWs2.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });
        expect((await f.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await f.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'Grant check', 'Edit `src/g.ts`.')]),
        );

        // Removing the only work session workspace from its grant must surface a readiness wait.
        const fWork = await b4Fixture(kind, {
          policyVersion: 'v1',
          checks: {
            [synthWorkCheck]: {
              profileVersion: 'v1',
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              requiredCapabilities: [synthCap],
            },
          },
          rules: [
            {
              id: 'synth-work-grant',
              match: { labels: ['work-grant'], roles: ['dev'] },
              requireChecks: [synthWorkCheck],
            },
          ],
        });
        try {
          const wDev = await fWork.register(tokens.contributor, {
            hostId: 'host-w-g',
            agentId: 'agent-w-g',
            bootId: 'boot-w-g',
            roles: ['planner', 'worker'],
            capabilities: ['linux', synthCap],
            workspaceIds: [workspace.id, fWork.devWs.id],
            maxConcurrent: 2,
            readiness: [
              offerFor(fWork.h.clock, {
                checkId: synthWorkCheck,
                profileDigest: synthWorkDigest,
                inputsDigest: synthWorkInputs,
                ttlMs: 30_000,
              }),
            ],
          });
          expect((await fWork.admit(['postbox', 'work-grant'])).status).toBe(200);
          await fWork.plan(
            wDev,
            tokens.contributor,
            withIntegration([task('tw', 'Work grant', 'Edit `src/wg.ts`.')]),
          );
          const grantA = fWork.h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
          await fWork.put(
            'grant_put',
            {
              ...grantInput('grant-a-drop-dev'),
              expectedRevision: grantA.revision,
              roles: ['planner', 'worker', 'reviewer'],
              capabilities: ['linux', synthCap],
              workspaces: [workspace],
              maxConcurrent: 8,
            },
            tokens.contributor,
          );
          const workWaits = fWork.h.services.shared!.verificationReadinessWaits(
            fWork.run() as never,
            fWork.scopeRec(),
          );
          expect(workWaits).toMatchObject([
            {
              stage: 'work',
              status: 'waiting_unavailable',
              missingChecks: [synthWorkCheck],
            },
          ]);
        } finally {
          await fWork.close();
        }
        await f.completeAndShip(dev, rev, 't1', 'grant-t1');
        await f.completeAndShip(dev, rev, 'integration', 'grant-integration');
        await f.confirmPublication();
        await f.reconcile('g-to-qa');

        const qaInv = (await f.inbox(hostA, 'qa', f.qaAToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        const qaClaim = await f.claim(hostA, f.qaAToken, f.qaClaimInput(hostA, qaInv, 'g-qa-a'));
        expect(qaClaim.status).toBe(200);
        const qaAssign = assignmentOf(qaClaim.body);
        const qaAttemptBefore = Number(f.run().qaAttempt);

        // Narrow B grant to ws-qa-b-1 only so B session (registered with ws-qa-b-1 & ws-qa-b-2) fails profile().
        const grantB = f.h.store.getSharedGrant(tenant, 'scope', 'pool-qa-b')!;
        await f.put(
          'grant_put',
          {
            ...grantInput('grant-b-narrow-ws'),
            poolId: 'pool-qa-b',
            expectedRevision: grantB.revision,
            roles: ['qa'],
            capabilities: [synthCap, 'qa'],
            workspaces: [f.qaBWs1],
            maxConcurrent: 2,
          },
          f.qaBToken,
        );
        const beforeBadRecover = obj(await f.status());
        const leaseA = (beforeBadRecover.leases as Rec[]).find(
          (l) => l.assignmentId === qaAssign.assignmentId,
        )!;
        const badRecover = await f.call('recover', {
          ...envelope('g-recover-bad'),
          runId: f.runId(),
          assignmentId: qaAssign.assignmentId,
          expectedRevision: beforeBadRecover.revision,
          expectedLeaseRevision: leaseA.leaseRevision,
          proofKind: 'isolated_workspace',
          proofEvidenceDigest: hash('g-stop-bad'),
          note: 'must reject narrowed-grant session',
          replacementWorkspaceId: f.qaBWs1.id,
        });
        expect(badRecover.status).toBe(403);
        const afterBadRecover = obj(await f.status());
        expect(
          (afterBadRecover.leases as Rec[]).find((l) => l.assignmentId === qaAssign.assignmentId)!
            .state,
        ).toBe('active');
        expect(Number(f.run().qaAttempt)).toBe(qaAttemptBefore);
        const coordAfterBad = f.run().coordination as {
          quarantines: unknown[];
          replacementWorkspaces?: Record<string, string>;
        };
        expect(coordAfterBad.quarantines).toEqual([]);
        expect(coordAfterBad.replacementWorkspaces).toBeUndefined();

        // Suppress unused variable lint if hostB is checked for 403
        expect(
          (
            await f.call(
              'inbox',
              {
                contractVersion: '1.0',
                correlationId: 'g-b',
                scopeId: 'scope',
                ...hostB,
                role: 'qa',
                limit: 10,
                waitMs: 0,
              },
              f.qaBToken,
            )
          ).status,
        ).toBe(403);

        // Register valid alternate B2 matching narrowed grant [ws-qa-b-1]; recover succeeds and B2 claims.
        const hostB2 = await f.register(f.qaBToken, {
          hostId: 'host-qa-b2-g',
          agentId: 'agent-qa-b2-g',
          bootId: 'boot-qa-b2-g',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });
        const goodRecover = await f.call('recover', {
          ...envelope('g-recover-good'),
          runId: f.runId(),
          assignmentId: qaAssign.assignmentId,
          expectedRevision: afterBadRecover.revision,
          expectedLeaseRevision: leaseA.leaseRevision,
          proofKind: 'isolated_workspace',
          proofEvidenceDigest: hash('g-stop-good'),
          note: 'valid alternate matches narrowed grant',
          replacementWorkspaceId: f.qaBWs1.id,
        });
        expect(goodRecover.status, JSON.stringify(goodRecover.body)).toBe(200);
        const invB2 = (await f.inbox(hostB2, 'qa', f.qaBToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        expect(invB2).toBeDefined();
        const claimB2 = await f.claim(hostB2, f.qaBToken, f.qaClaimInput(hostB2, invB2, 'g-qa-b2'));
        expect(claimB2.status, JSON.stringify(claimB2.body)).toBe(200);
        expect(claimB2.body.workspaceId).toBe(f.qaBWs1.id);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'excludes draining sessions from new gated inbox, claim, and selectedMemberId while preserving existing ownership (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthWorkCheck]: {
            profileVersion: 'v1',
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'drain-work',
            match: { labels: ['drain-ready'], roles: ['dev'] },
            requireChecks: [synthWorkCheck],
          },
        ],
      });
      try {
        const planner = await f.register(tokens.contributor, {
          hostId: 'host-drain-plan',
          agentId: 'agent-drain-plan',
          bootId: 'boot-drain-plan',
          roles: ['planner'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id],
          maxConcurrent: 1,
        });
        const worker = await f.register(tokens.contributor, {
          hostId: 'host-drain-work',
          agentId: 'agent-drain-work',
          bootId: 'boot-drain-work',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.devWs.id],
          maxConcurrent: 1,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 30_000,
            }),
          ],
        });
        expect((await f.admit(['postbox', 'drain-ready'])).status).toBe(200);
        const planInv = (await f.inbox(planner, 'planner', tokens.contributor)).find(
          (d) => d.kind === 'planning_request',
        )!;
        const planClaim = obj(
          await f.put(
            'claim',
            {
              ...envelope('drain-plan-claim'),
              runId: f.runId(),
              ...planner,
              kind: 'planning',
              processInstanceId: 'proc-drain-plan',
              invitationMessageId: planInv.messageId,
              expectedPlanningAttempt: planInv.planningAttempt,
              designReviewReceiptId: 'design',
            },
            tokens.contributor,
          ),
        );
        const design = obj(planClaim.designAuthorization);
        const status0 = obj(await f.status());
        // Plan one task first so worker has a memberId registered on the run.
        await f.put(
          'plan',
          {
            ...envelope('drain-plan'),
            runId: f.runId(),
            ...planner,
            assignmentId: planClaim.assignmentId,
            token: planClaim.token,
            processInstanceId: planClaim.processInstanceId,
            planningAttempt: planClaim.planningAttempt,
            expectedRevision: status0.revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            tasks: withIntegration([task('t1', 'Drain test', 'Edit `src/d.ts`.')]),
          },
          tokens.contributor,
        );
        const t1Id = f.taskLabels().t1!.taskId;
        const t1Inv = (
          f.run().coordination as {
            invitations: Array<{
              kind: string;
              taskId: string;
              messageId: string;
              attempt: number;
            }>;
          }
        ).invitations.find((i) => i.kind === 'work' && i.taskId === t1Id)!;

        // Heartbeat draining WITH fresh matching offer: wait visible, inbox empty, claim 403, zero attempt burn.
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'draining', 'drain-hb-on', [
          offerFor(f.h.clock, {
            checkId: synthWorkCheck,
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            ttlMs: 30_000,
          }),
        ]);
        expect(
          f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
        ).toMatchObject([{ stage: 'work', status: 'waiting_unavailable' }]);
        expect(await f.inbox(worker, 'worker', tokens.contributor)).toEqual([]);
        const attemptBefore = f.h.store.getTask(tenant, t1Id)!.attempt;
        const drainClaim = await f.claim(worker, tokens.contributor, {
          requestId: 'drain-claim-bad',
          kind: 'work',
          processInstanceId: 'proc-drain-bad',
          invitationMessageId: t1Inv.messageId,
          taskId: t1Id,
          expectedAttempt: t1Inv.attempt,
        });
        expect(drainClaim.status).toBe(403);
        expect(f.h.store.getTask(tenant, t1Id)!.attempt).toBe(attemptBefore);

        // Returning to idle with fresh readiness wakes long-poll and allows claim.
        const longPoll = f.inbox(worker, 'worker', tokens.contributor, 5_000);
        await new Promise((resolve) => setTimeout(resolve, 40));
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'idle', 'drain-hb-idle', [
          offerFor(f.h.clock, {
            checkId: synthWorkCheck,
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            ttlMs: 30_000,
          }),
        ]);
        const woken = await longPoll;
        const wokenInv = woken.find((d) => d.kind === 'work_available' && d.taskId === t1Id)!;
        expect(wokenInv).toBeDefined();
        const goodClaim = await f.claim(worker, tokens.contributor, {
          requestId: 'drain-claim-good',
          kind: 'work',
          processInstanceId: 'proc-drain-good',
          invitationMessageId: wokenInv.messageId,
          taskId: t1Id,
          expectedAttempt: wokenInv.attempt,
        });
        expect(goodClaim.status, JSON.stringify(goodClaim.body)).toBe(200);
        const workAssign = assignmentOf(goodClaim.body);

        // Existing owner transitioning to draining keeps ownership and can renew its lease.
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(worker, tokens.contributor, 'draining', 'drain-hb-after-claim', [
          offerFor(f.h.clock, {
            checkId: synthWorkCheck,
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            ttlMs: 30_000,
          }),
        ]);
        const renew = await f.call(
          'lease_renew',
          {
            ...envelope('drain-renew'),
            runId: f.runId(),
            ...worker,
            kind: 'work',
            assignmentId: workAssign.assignmentId,
            token: workAssign.token,
            processInstanceId: workAssign.processInstanceId,
            taskId: t1Id,
            attempt: workAssign.attempt,
            expectedLeaseRevision: 0,
            renewSequence: 1,
            progressSequence: 0,
            processState: 'running',
          },
          tokens.contributor,
        );
        expect(renew.status, JSON.stringify(renew.body)).toBe(200);

        // selectedMemberId targeting draining worker in change_amend is rejected (403).
        const workerMemberId = (
          f.run().memberIdentities as Array<{ memberId: string; sessionId: string; role: string }>
        ).find((m) => m.sessionId === worker.sessionId && m.role === 'worker')!.memberId;
        await f.call('recover', {
          ...envelope('drain-release'),
          runId: f.runId(),
          assignmentId: workAssign.assignmentId,
          expectedRevision: obj(await f.status()).revision,
          expectedLeaseRevision: 1,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('drain-stop'),
          note: 'release before change request',
        });
        const cr = obj(
          await f.put(
            'change_request',
            {
              ...envelope('drain-cr'),
              runId: f.runId(),
              blocker: {
                classification: 'in_scope_prerequisite',
                reason: 'check draining selectedMemberId',
                affectedTaskIds: [t1Id],
                evidenceDigest: hash('drain-cr-evidence'),
              },
            },
            tokens.operator,
          ),
        );
        const badAmend = await f.call(
          'change_amend',
          {
            ...envelope('drain-amend-bad'),
            runId: f.runId(),
            ...planner,
            assignmentId: planClaim.assignmentId,
            token: planClaim.token,
            processInstanceId: planClaim.processInstanceId,
            planningAttempt: planClaim.planningAttempt,
            changeRequestId: String(cr.requestId),
            expectedRevision: obj(await f.status()).revision,
            designManifestDigest: design.manifestDigest,
            designReviewReceiptId: design.receiptId,
            expectedDesignRegistryRevision: design.registryRevision,
            newTasks: [
              task('t2', 'Drain pinned', 'Edit `src/d2.ts`.', {
                selectedMemberId: workerMemberId,
              }),
            ],
            addDependencies: [{ taskId: t1Id, dependsOn: ['t2'] }],
          },
          tokens.contributor,
        );
        expect(badAmend.status).toBe(403);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'allows exact claim replay after readiness withdrawal or expiry without creating a second assignment (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'replay-qa',
            match: { labels: ['synthetic-qa'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
        ],
      });
      try {
        const dev = await f.register(tokens.contributor, {
          hostId: 'host-rp-dev',
          agentId: 'agent-rp-dev',
          bootId: 'boot-rp-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, f.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await f.register(tokens.other, {
          hostId: 'host-rp-rev',
          agentId: 'agent-rp-rev',
          bootId: 'boot-rp-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
        });
        const qaA = await f.register(f.qaAToken, {
          hostId: 'host-rp-qa',
          agentId: 'agent-rp-qa',
          bootId: 'boot-rp-qa',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaAWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 10_000 })],
        });
        expect((await f.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await f.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'Replay test', 'Edit `src/rp.ts`.')]),
        );
        await f.completeAndShip(dev, rev, 't1', 'replay-t1');
        await f.completeAndShip(dev, rev, 'integration', 'replay-integration');
        await f.confirmPublication();
        await f.reconcile('rp-to-qa');
        expect(
          f.run().qaState,
          JSON.stringify({
            state: f.run().stage,
            qaState: f.run().qaState,
            wait: f.run().waitReason,
          }),
        ).toBe('in_qa');
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(qaA, f.qaAToken, 'idle', 'rp-hb-fresh-0', [
          offerFor(f.h.clock, { ttlMs: 10_000 }),
        ]);

        const qaInv = (await f.inbox(qaA, 'qa', f.qaAToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        expect(qaInv).toBeDefined();

        // Before claim: expiry MUST reject (403) with zero assignment created.
        f.h.clock.advanceMs(12_000);
        const beforeClaimExpired = await f.claim(
          qaA,
          f.qaAToken,
          f.qaClaimInput(qaA, qaInv, 'rp-expired-before'),
        );
        expect(beforeClaimExpired.status).toBe(403);
        expect(
          (
            (f.run().coordination as { assignments: Array<{ kind: string }> }).assignments ?? []
          ).filter((a) => a.kind === 'qa'),
        ).toHaveLength(0);

        // Fresh offer allows claim (200).
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(qaA, f.qaAToken, 'idle', 'rp-hb-ready', [
          offerFor(f.h.clock, { ttlMs: 10_000 }),
        ]);
        const claimInput = f.qaClaimInput(qaA, qaInv, 'rp-claim-exact');
        const firstClaim = await f.claim(qaA, f.qaAToken, claimInput);
        expect(firstClaim.status, JSON.stringify(firstClaim.body)).toBe(200);
        const firstAssign = assignmentOf(firstClaim.body);

        // After commit: withdraw readiness via heartbeat([]) -> exact retry MUST return 200 with same token.
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(qaA, f.qaAToken, 'working', 'rp-hb-withdraw', []);
        const replayAfterWithdraw = await f.claim(qaA, f.qaAToken, claimInput);
        expect(replayAfterWithdraw.status, JSON.stringify(replayAfterWithdraw.body)).toBe(200);
        expect(assignmentOf(replayAfterWithdraw.body).assignmentId).toBe(firstAssign.assignmentId);
        expect(assignmentOf(replayAfterWithdraw.body).token).toBe(firstAssign.token);

        // After commit: advance past offer TTL (lease still active at 60s) -> exact retry still returns 200.
        f.h.clock.advanceMs(15_000);
        const replayAfterExpiry = await f.claim(qaA, f.qaAToken, claimInput);
        expect(replayAfterExpiry.status, JSON.stringify(replayAfterExpiry.body)).toBe(200);
        expect(assignmentOf(replayAfterExpiry.body).assignmentId).toBe(firstAssign.assignmentId);
        expect(assignmentOf(replayAfterExpiry.body).token).toBe(firstAssign.token);

        // Different requestId or changed payload must reject (409) and never create a second assignment.
        const diffRequest = await f.claim(qaA, f.qaAToken, {
          ...claimInput,
          requestId: 'rp-claim-other-id',
        });
        expect(diffRequest.status).toBe(409);
        const changedPayload = await f.claim(qaA, f.qaAToken, {
          ...claimInput,
          processInstanceId: 'proc-rp-tampered',
        });
        expect(changedPayload.status).toBe(409);
        expect(
          (
            (f.run().coordination as { assignments: Array<{ kind: string }> }).assignments ?? []
          ).filter((a) => a.kind === 'qa'),
        ).toHaveLength(1);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'evaluates multi-check stages per distinct check without falsely reporting covered checks missing or authorizing partial hosts (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthWorkCheck]: {
            profileVersion: 'v1',
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            requiredCapabilities: [synthCap],
          },
          [synthReviewCheck]: {
            profileVersion: 'v1',
            profileDigest: synthReviewDigest,
            inputsDigest: synthReviewInputs,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'multi-work-checks',
            match: { labels: ['multi-check'], roles: ['dev'] },
            requireChecks: [synthWorkCheck, synthReviewCheck],
          },
        ],
      });
      try {
        const planner = await f.register(tokens.contributor, {
          hostId: 'host-mc-plan',
          agentId: 'agent-mc-plan',
          bootId: 'boot-mc-plan',
          roles: ['planner'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id],
          maxConcurrent: 1,
        });
        const hostA = await f.register(tokens.contributor, {
          hostId: 'host-mc-a',
          agentId: 'agent-mc-a',
          bootId: 'boot-mc-a',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.devWs.id],
          maxConcurrent: 1,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 30_000,
            }),
          ],
        });
        const hostB = await f.register(tokens.other, {
          hostId: 'host-mc-b',
          agentId: 'agent-mc-b',
          bootId: 'boot-mc-b',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 1,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthReviewCheck,
              profileDigest: synthReviewDigest,
              inputsDigest: synthReviewInputs,
              ttlMs: 30_000,
            }),
          ],
        });
        expect((await f.admit(['postbox', 'multi-check'])).status).toBe(200);
        await f.plan(
          planner,
          tokens.contributor,
          withIntegration([task('t1', 'Multi-check', 'Edit `src/mc.ts`.')]),
        );
        const t1Id = f.taskLabels().t1!.taskId;
        const t1Inv = (
          f.run().coordination as {
            invitations: Array<{
              kind: string;
              taskId: string;
              messageId: string;
              attempt: number;
            }>;
          }
        ).invitations.find((i) => i.kind === 'work' && i.taskId === t1Id)!;

        // Neither partial host may see or claim work requiring both checks.
        expect(await f.inbox(hostA, 'worker', tokens.contributor)).toEqual([]);
        expect(await f.inbox(hostB, 'worker', tokens.other)).toEqual([]);
        expect(
          (
            await f.claim(hostA, tokens.contributor, {
              requestId: 'mc-claim-a',
              kind: 'work',
              processInstanceId: 'proc-mc-a',
              invitationMessageId: t1Inv.messageId,
              taskId: t1Id,
              expectedAttempt: t1Inv.attempt,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await f.claim(hostB, tokens.other, {
              requestId: 'mc-claim-b',
              kind: 'work',
              processInstanceId: 'proc-mc-b',
              invitationMessageId: t1Inv.messageId,
              taskId: t1Id,
              expectedAttempt: t1Inv.attempt,
            })
          ).status,
        ).toBe(403);

        // Wait diagnostics MUST evaluate per distinct check: neither check is missing!
        const splitWaits = f.h.services.shared!.verificationReadinessWaits(
          f.run() as never,
          f.scopeRec(),
        );
        expect(splitWaits).toMatchObject([
          {
            stage: 'work',
            status: 'waiting_split_host_deferred',
            requiredChecks: [synthWorkCheck, synthReviewCheck],
            missingChecks: [],
            coveredChecks: [synthWorkCheck, synthReviewCheck],
            singleHostEligible: false,
          },
        ]);

        // Withdraw hostB offer -> ONLY synthReviewCheck is missing.
        f.h.clock.advanceMs(1_000);
        await f.heartbeat(hostB, tokens.other, 'idle', 'mc-hb-b-withdraw', []);
        const missingWaits = f.h.services.shared!.verificationReadinessWaits(
          f.run() as never,
          f.scopeRec(),
        );
        expect(missingWaits).toMatchObject([
          {
            stage: 'work',
            status: 'waiting_unavailable',
            requiredChecks: [synthWorkCheck, synthReviewCheck],
            missingChecks: [synthReviewCheck],
            coveredChecks: [synthWorkCheck],
            singleHostEligible: false,
          },
        ]);

        // A single host covering BOTH checks becomes eligible and claims cleanly.
        const hostC = await f.register(tokens.contributor, {
          hostId: 'host-mc-c',
          agentId: 'agent-mc-c',
          bootId: 'boot-mc-c',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.devWs.id],
          maxConcurrent: 1,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 30_000,
            }),
            offerFor(f.h.clock, {
              checkId: synthReviewCheck,
              profileDigest: synthReviewDigest,
              inputsDigest: synthReviewInputs,
              ttlMs: 30_000,
            }),
          ],
        });
        expect(
          f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
        ).toEqual([]);
        const invC = (await f.inbox(hostC, 'worker', tokens.contributor)).find(
          (d) => d.kind === 'work_available' && d.taskId === t1Id,
        )!;
        expect(invC).toBeDefined();
        expect(
          (
            await f.claim(hostC, tokens.contributor, {
              requestId: 'mc-claim-c',
              kind: 'work',
              processInstanceId: 'proc-mc-c',
              invitationMessageId: invC.messageId,
              taskId: t1Id,
              expectedAttempt: invC.attempt,
            })
          ).status,
        ).toBe(200);
        expect(await f.inbox(hostA, 'worker', tokens.contributor)).toEqual([]);
      } finally {
        await f.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'redelivers unacknowledged claimed gated work and QA invitations through inbox after readiness expiry, withdrawal, or draining (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthWorkCheck]: {
            profileVersion: 'v1',
            profileDigest: synthWorkDigest,
            inputsDigest: synthWorkInputs,
            requiredCapabilities: [synthCap],
          },
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'redeliver-work',
            match: { labels: ['redeliver'], roles: ['dev'] },
            requireChecks: [synthWorkCheck],
          },
          {
            id: 'redeliver-qa',
            match: { labels: ['redeliver'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
        ],
      });
      try {
        const planner = await f.register(tokens.contributor, {
          hostId: 'host-rd-plan',
          agentId: 'agent-rd-plan',
          bootId: 'boot-rd-plan',
          roles: ['planner'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id],
          maxConcurrent: 1,
        });
        const hostA = await f.register(tokens.contributor, {
          hostId: 'host-rd-a',
          agentId: 'agent-rd-a',
          bootId: 'boot-rd-a',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.devWs.id],
          maxConcurrent: 2,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 3_000,
            }),
          ],
        });
        const hostB = await f.register(tokens.other, {
          hostId: 'host-rd-b',
          agentId: 'agent-rd-b',
          bootId: 'boot-rd-b',
          roles: ['worker'],
          protocolCapabilities: ['verification-jobs-v1'],
          capabilities: ['linux', synthCap],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
          readiness: [
            offerFor(f.h.clock, {
              checkId: synthWorkCheck,
              profileDigest: synthWorkDigest,
              inputsDigest: synthWorkInputs,
              ttlMs: 60_000,
            }),
          ],
        });

        expect((await f.admit(['postbox', 'redeliver'])).status).toBe(200);
        await f.plan(
          planner,
          tokens.contributor,
          withIntegration([
            task('t1', 'Owned claimed task', 'Edit `src/rd1.ts`.'),
            task('t2', 'Unclaimed gated task', 'Edit `src/rd2.ts`.'),
          ]),
        );
        const t1Id = f.taskLabels().t1!.taskId;
        const t2Id = f.taskLabels().t2!.taskId;
        const invsA = await f.inbox(hostA, 'worker', tokens.contributor);
        const t1Inv = invsA.find((d) => d.kind === 'work_available' && d.taskId === t1Id)!;
        const t2Inv = invsA.find((d) => d.kind === 'work_available' && d.taskId === t2Id)!;
        expect(t1Inv).toBeDefined();
        expect(t2Inv).toBeDefined();

        // hostA claims t1 (response lost: never acks t1Inv.messageId); t2 stays unclaimed.
        const t1ClaimInput = {
          requestId: 'rd-claim-t1',
          kind: 'work',
          processInstanceId: 'proc-rd-t1',
          invitationMessageId: t1Inv.messageId,
          taskId: t1Id,
          expectedAttempt: t1Inv.attempt,
        };
        const t1First = await f.claim(hostA, tokens.contributor, t1ClaimInput);
        expect(t1First.status, JSON.stringify(t1First.body)).toBe(200);
        const t1Assign = assignmentOf(t1First.body);

        // Advance past readiness TTL (3s -> +4s) while lease/session remain valid.
        f.h.clock.advanceMs(4_000);
        const afterExpiryInbox = await f.inbox(hostA, 'worker', tokens.contributor);
        expect(afterExpiryInbox.some((d) => d.kind === 'work_available' && d.taskId === t1Id)).toBe(
          true,
        );
        expect(afterExpiryInbox.some((d) => d.kind === 'work_available' && d.taskId === t2Id)).toBe(
          false,
        );
        expect(
          (await f.inbox(hostB, 'worker', tokens.other)).some(
            (d) => d.kind === 'work_available' && d.taskId === t1Id,
          ),
        ).toBe(false);
        // Unclaimed t2 remains strictly gated (403 FORBIDDEN).
        expect(
          (
            await f.claim(hostA, tokens.contributor, {
              requestId: 'rd-claim-t2-expired',
              kind: 'work',
              processInstanceId: 'proc-rd-t2',
              invitationMessageId: t2Inv.messageId,
              taskId: t2Id,
              expectedAttempt: t2Inv.attempt,
            })
          ).status,
        ).toBe(403);
        // Exact retry of t1 returns 200 with same assignment/token.
        const t1Retry = await f.claim(hostA, tokens.contributor, t1ClaimInput);
        expect(t1Retry.status, JSON.stringify(t1Retry.body)).toBe(200);
        expect(assignmentOf(t1Retry.body).assignmentId).toBe(t1Assign.assignmentId);
        expect(assignmentOf(t1Retry.body).token).toBe(t1Assign.token);

        // Withdraw readiness explicitly AND drain: owner still gets t1 redelivery, NOT t2.
        await f.heartbeat(hostA, tokens.contributor, 'draining', 'rd-hb-withdraw-drain', []);
        const afterDrainInbox = await f.inbox(hostA, 'worker', tokens.contributor);
        expect(afterDrainInbox.some((d) => d.kind === 'work_available' && d.taskId === t1Id)).toBe(
          true,
        );
        expect(afterDrainInbox.some((d) => d.kind === 'work_available' && d.taskId === t2Id)).toBe(
          false,
        );

        // Keep session alive while t1's unrenewed lease expires; inbox must NOT redeliver t1 even to the original owner.
        for (let step = 0; step < 5; step++) {
          f.h.clock.advanceMs(20_000);
          await f.heartbeat(hostA, tokens.contributor, 'working', `rd-hb-late-t1-${step}`, []);
        }
        expect(
          (await f.inbox(hostA, 'worker', tokens.contributor)).some(
            (d) => d.kind === 'work_available' && d.taskId === t1Id,
          ),
        ).toBe(false);
        expect(
          (
            (f.run().coordination as { assignments: Array<{ kind: string; taskId?: string }> })
              .assignments ?? []
          ).filter((a) => a.kind === 'work' && a.taskId === t1Id),
        ).toHaveLength(1);
      } finally {
        await f.close();
      }

      // QA sub-case in a clean fixture: claim QA without acking, then verify owner-only redelivery across expiry, withdrawal, and draining.
      const qf = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'redeliver-qa-only',
            match: { labels: ['synthetic-qa'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
        ],
      });
      try {
        const dev = await qf.register(tokens.contributor, {
          hostId: 'host-rd-qa-dev',
          agentId: 'agent-rd-qa-dev',
          bootId: 'boot-rd-qa-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, qf.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await qf.register(tokens.other, {
          hostId: 'host-rd-qa-rev',
          agentId: 'agent-rd-qa-rev',
          bootId: 'boot-rd-qa-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [qf.revWs.id],
          maxConcurrent: 2,
        });
        expect((await qf.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await qf.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'QA redeliver', 'Edit `src/rdqa.ts`.')]),
        );
        await qf.completeAndShip(dev, rev, 't1', 'rdqa-t1');
        await qf.completeAndShip(dev, rev, 'integration', 'rdqa-int');
        await qf.confirmPublication();
        await qf.reconcile('rdqa-to-qa');
        expect(qf.run().qaState).toBe('in_qa');
        // QA sub-case: register qaA & qaB, claim QA with qaA without acking, then test withdraw, expiry, and draining.
        const qaA = await qf.register(qf.qaAToken, {
          hostId: 'host-rd-qa-a',
          agentId: 'agent-rd-qa-a',
          bootId: 'boot-rd-qa-a',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [qf.qaAWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(qf.h.clock, { ttlMs: 3_000 })],
        });
        const qaB = await qf.register(qf.qaBToken, {
          hostId: 'host-rd-qa-b',
          agentId: 'agent-rd-qa-b',
          bootId: 'boot-rd-qa-b',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [qf.qaBWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(qf.h.clock, { ttlMs: 60_000 })],
        });
        const qaInv = (await qf.inbox(qaA, 'qa', qf.qaAToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        expect(qaInv).toBeDefined();
        const qaClaimInput = qf.qaClaimInput(qaA, qaInv, 'rd-qa-claim');
        const qaFirst = await qf.claim(qaA, qf.qaAToken, qaClaimInput);
        expect(qaFirst.status, JSON.stringify(qaFirst.body)).toBe(200);
        const qaAssign = assignmentOf(qaFirst.body);

        // 1. After expiry
        qf.h.clock.advanceMs(4_000);
        expect(
          (await qf.inbox(qaA, 'qa', qf.qaAToken)).some((d) => d.kind === 'qa_available'),
        ).toBe(true);
        expect(
          (await qf.inbox(qaB, 'qa', qf.qaBToken)).some((d) => d.kind === 'qa_available'),
        ).toBe(false);
        const qaRetryExpiry = await qf.claim(qaA, qf.qaAToken, qaClaimInput);
        expect(qaRetryExpiry.status).toBe(200);
        expect(assignmentOf(qaRetryExpiry.body).token).toBe(qaAssign.token);

        // 2. After withdrawal
        await qf.heartbeat(qaA, qf.qaAToken, 'working', 'rd-qa-withdraw', []);
        expect(
          (await qf.inbox(qaA, 'qa', qf.qaAToken)).some((d) => d.kind === 'qa_available'),
        ).toBe(true);
        const qaRetryWithdraw = await qf.claim(qaA, qf.qaAToken, qaClaimInput);
        expect(qaRetryWithdraw.status).toBe(200);
        expect(assignmentOf(qaRetryWithdraw.body).token).toBe(qaAssign.token);

        // 3. After draining
        await qf.heartbeat(qaA, qf.qaAToken, 'draining', 'rd-qa-drain', []);
        expect(
          (await qf.inbox(qaA, 'qa', qf.qaAToken)).some((d) => d.kind === 'qa_available'),
        ).toBe(true);
        const qaRetryDrain = await qf.claim(qaA, qf.qaAToken, qaClaimInput);
        expect(qaRetryDrain.status).toBe(200);
        expect(assignmentOf(qaRetryDrain.body).token).toBe(qaAssign.token);

        expect(
          (
            (qf.run().coordination as { assignments: Array<{ kind: string }> }).assignments ?? []
          ).filter((a) => a.kind === 'qa'),
        ).toHaveLength(1);

        // Keep session alive while QA's unrenewed lease expires; inbox must NOT redeliver to qaA.
        for (let step = 0; step < 5; step++) {
          qf.h.clock.advanceMs(20_000);
          await qf.heartbeat(qaA, qf.qaAToken, 'working', `rd-qa-late-${step}`, []);
        }
        expect(
          (await qf.inbox(qaA, 'qa', qf.qaAToken)).some((d) => d.kind === 'qa_available'),
        ).toBe(false);
      } finally {
        await qf.close();
      }
    },
    scenarioTimeout,
  );

  it.each(['memory', 'sqlite'] as const)(
    'enforces static QA isolated workspace eligibility consistently across waits, inbox, and claim while preserving legacy QA (%s)',
    async (kind) => {
      const f = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {
          [synthCheck]: {
            profileVersion: synthProfileVersion,
            profileDigest: synthProfileDigest,
            inputsDigest: synthInputsDigest,
            requiredCapabilities: [synthCap],
          },
        },
        rules: [
          {
            id: 'qa-iso-parity',
            match: { labels: ['synthetic-qa'], roles: ['qa'] },
            requireChecks: [synthCheck],
          },
        ],
      });
      try {
        const qaExclWs = {
          id: 'ws-qa-a-excl',
          repositoryId: '20',
          isolation: 'exclusive' as const,
        };
        const qaACred = f.h.shared.credentials.find((c) => c.id === 'b4-qa-a')!;
        qaACred.workspaces.push(qaExclWs);
        const currentGrant = f.h.store.getSharedGrant(tenant, 'scope', 'pool-qa-a')!;
        expect(
          (
            await f.call(
              'grant_put',
              {
                ...grantInput('grant-qa-a-excl'),
                poolId: 'pool-qa-a',
                expectedRevision: currentGrant.revision,
                roles: ['qa'],
                capabilities: [synthCap, 'qa'],
                workspaces: [f.qaAWs1, f.qaAWs2, qaExclWs],
                maxConcurrent: 2,
              },
              f.qaAToken,
            )
          ).status,
        ).toBe(200);

        const dev = await f.register(tokens.contributor, {
          hostId: 'host-iso-dev',
          agentId: 'agent-iso-dev',
          bootId: 'boot-iso-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, f.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await f.register(tokens.other, {
          hostId: 'host-iso-rev',
          agentId: 'agent-iso-rev',
          bootId: 'boot-iso-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [f.revWs.id],
          maxConcurrent: 2,
        });
        // Register QA host with ONLY exclusive workspace plus a fresh matching readiness offer.
        const qaExcl = await f.register(f.qaAToken, {
          hostId: 'host-iso-qa-excl',
          agentId: 'agent-iso-qa-excl',
          bootId: 'boot-iso-qa-excl',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [qaExclWs.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });

        expect((await f.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await f.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'ISO parity', 'Edit `src/iso.ts`.')]),
        );
        await f.completeAndShip(dev, rev, 't1', 'iso-t1');
        await f.completeAndShip(dev, rev, 'integration', 'iso-int');
        await f.confirmPublication();
        await f.reconcile('iso-to-qa');
        expect(f.run().qaState).toBe('in_qa');

        const qaInvRecord = (
          f.run().coordination as {
            invitations: Array<{
              runId?: string;
              kind: string;
              messageId: string;
              attempt: number;
              reviewedIntegrationSha: string;
            }>;
          }
        ).invitations.find((i) => i.kind === 'qa')!;
        const qaInv = { ...qaInvRecord, runId: String(f.run().runId) };
        expect(qaInv).toBeDefined();

        // Waits reports waiting_unavailable; inbox omits qa_available; direct claim returns 403 FORBIDDEN (not 409 CAPACITY_EXCEEDED).
        expect(
          f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
        ).toMatchObject([{ stage: 'qa', status: 'waiting_unavailable' }]);
        expect(
          (await f.inbox(qaExcl, 'qa', f.qaAToken)).some((d) => d.kind === 'qa_available'),
        ).toBe(false);
        const exclClaim = await f.claim(
          qaExcl,
          f.qaAToken,
          f.qaClaimInput(qaExcl, qaInv, 'iso-claim-excl'),
        );
        expect(exclClaim.status, JSON.stringify(exclClaim.body)).toBe(403);
        expect(
          (
            (f.run().coordination as { assignments: Array<{ kind: string }> }).assignments ?? []
          ).filter((a) => a.kind === 'qa'),
        ).toHaveLength(0);
        expect(f.run().qaAttempt).toBe(qaInv.attempt);

        // Alternate QA host registering a granted isolated workspace plus fresh matching offer clears waits and claims 200.
        const qaIso = await f.register(f.qaBToken, {
          hostId: 'host-iso-qa-ok',
          agentId: 'agent-iso-qa-ok',
          bootId: 'boot-iso-qa-ok',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [f.qaBWs1.id],
          maxConcurrent: 1,
          readiness: [offerFor(f.h.clock, { ttlMs: 30_000 })],
        });
        expect(
          f.h.services.shared!.verificationReadinessWaits(f.run() as never, f.scopeRec()),
        ).toEqual([]);
        const isoDelivery = (await f.inbox(qaIso, 'qa', f.qaBToken)).find(
          (d) => d.kind === 'qa_available',
        );
        expect(isoDelivery).toBeDefined();
        expect(
          (await f.claim(qaIso, f.qaBToken, f.qaClaimInput(qaIso, qaInv, 'iso-claim-ok'))).status,
        ).toBe(200);
      } finally {
        await f.close();
      }

      // Legacy non-opted-in QA scope (no required QA checks) remains unchanged without readiness offers.
      const lf = await b4Fixture(kind, {
        policyVersion: 'v1',
        checks: {},
        rules: [],
      });
      try {
        const dev = await lf.register(tokens.contributor, {
          hostId: 'host-leg-dev',
          agentId: 'agent-leg-dev',
          bootId: 'boot-leg-dev',
          roles: ['planner', 'worker'],
          capabilities: ['linux'],
          workspaceIds: [workspace.id, lf.devWs.id],
          maxConcurrent: 2,
        });
        const rev = await lf.register(tokens.other, {
          hostId: 'host-leg-rev',
          agentId: 'agent-leg-rev',
          bootId: 'boot-leg-rev',
          roles: ['reviewer'],
          capabilities: ['linux'],
          workspaceIds: [lf.revWs.id],
          maxConcurrent: 2,
        });
        const qaLegacy = await lf.register(lf.qaAToken, {
          hostId: 'host-leg-qa',
          agentId: 'agent-leg-qa',
          bootId: 'boot-leg-qa',
          roles: ['qa'],
          capabilities: [synthCap],
          workspaceIds: [lf.qaAWs1.id],
          maxConcurrent: 1,
        });
        expect((await lf.admit(['postbox', 'synthetic-qa'])).status).toBe(200);
        await lf.plan(
          dev,
          tokens.contributor,
          withIntegration([task('t1', 'Legacy QA', 'Edit `src/leg.ts`.')]),
        );
        await lf.completeAndShip(dev, rev, 't1', 'leg-t1');
        await lf.completeAndShip(dev, rev, 'integration', 'leg-int');
        await lf.confirmPublication();
        await lf.reconcile('leg-to-qa');
        const legQaInv = (await lf.inbox(qaLegacy, 'qa', lf.qaAToken)).find(
          (d) => d.kind === 'qa_available',
        )!;
        expect(legQaInv).toBeDefined();
        expect(
          (await lf.claim(qaLegacy, lf.qaAToken, lf.qaClaimInput(qaLegacy, legQaInv, 'leg-qa-ok')))
            .status,
        ).toBe(200);
      } finally {
        await lf.close();
      }
    },
    scenarioTimeout,
  );
});
