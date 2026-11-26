import { GitHubClient } from '../../src/adapters/github';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, verify } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  sharedHarness,
  scopeInput,
  grantInput,
  registerInput,
  envelope,
  tokens,
  hash,
} from './shared-026';

/** Actual fake GitHub HTTP. S3 clients use real App/REST adapter; no target calls. */
export async function githubHarness(kind: 'memory' | 'sqlite' = 'memory') {
  const h = await sharedHarness(kind);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyFile = join(h.root, 'fake-app.pem');
  await writeFile(keyFile, pem, { mode: 0o600 });
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const issues: Array<Record<string, unknown>> = [];
  const comments: Array<Record<string, unknown>> = [];
  const parents = new Map<string, string>();
  const dependencies = new Map<string, Set<string>>();
  const faults = {
    issuePageSize: undefined as number | undefined,
    issuePages: [] as number[],
    rateLimitIssueReset: undefined as string | undefined,
    loseIssue: false,
    loseComment: false,
    hideCreated: false,
    partial: false,
    unsupported: false,
    unavailable: false,
    numericIds: false,
    partialRepositories: false,
    redirectRepository: false,
    installationOverrides: {} as Record<string, unknown>,
    repositoryOverrides: {} as Record<string, unknown>,
    beforeIssueRead: undefined as (() => void | Promise<void>) | undefined,
  };
  let baseUrl = '';
  const appUser = { login: 'fixture-app[bot]', type: 'Bot' };
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const parse = JSON.parse as (
      text: string,
      reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
    ) => unknown;
    const body = raw
      ? (parse(raw, (key, value, context) =>
          ['sub_issue_id', 'issue_id'].includes(key) &&
          typeof value === 'number' &&
          !Number.isSafeInteger(value)
            ? context?.source
            : value,
        ) as Record<string, unknown>)
      : {};
    const url = new URL(request.url!, baseUrl);
    const path = url.pathname;
    const method = request.method!;
    calls.push({ method, path, body });
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(
        faults.numericIds
          ? JSON.stringify(value).replace(/"(id|app_id)":"([0-9]+)"/g, '"$1":$2')
          : JSON.stringify(value),
      );
    };
    if (request.headers['x-github-api-version'] !== '2026-03-10')
      return send(400, { message: 'version required' });
    if (faults.unavailable) return send(503, {});
    if (path === '/app' || path.startsWith('/app/installations/')) {
      const jwt = request.headers.authorization?.slice(7).split('.') ?? [];
      if (
        jwt.length !== 3 ||
        !verify(
          'RSA-SHA256',
          Buffer.from(jwt[0] + '.' + jwt[1]),
          publicKey,
          Buffer.from(jwt[2]!, 'base64url'),
        )
      )
        return send(401, {});
      if (path === '/app') return send(200, { id: 1, slug: 'fixture-app' });
      if (path === '/app/installations/10')
        return send(200, {
          id: 10,
          app_id: 1,
          suspended_at: null,
          permissions: { issues: 'write', metadata: 'read' },
          ...faults.installationOverrides,
        });
      if (path === '/app/installations/10/access_tokens' && method === 'POST')
        return send(201, {
          token: 'fake-installation-token',
          expires_at: '2099-01-01T00:00:00Z',
          permissions: { issues: 'write', metadata: 'read' },
        });
      return send(404, {});
    }
    if (request.headers.authorization !== 'Bearer fake-installation-token') return send(401, {});
    const repository = {
      id: 20,
      name: 'repo',
      owner: { login: 'owner' },
      full_name: 'owner/repo',
      ...faults.repositoryOverrides,
    };
    if (path === '/installation/repositories') {
      if (faults.partialRepositories)
        response.setHeader(
          'link',
          '<' + baseUrl + '/installation/repositories?page=2>; rel="next"',
        );
      return send(200, { repositories: [repository] });
    }
    if (path === '/repos/owner/repo') {
      if (faults.redirectRepository) {
        response.writeHead(302, { location: baseUrl + '/untrusted' });
        response.end();
        return;
      }
      return send(200, repository);
    }
    const prefix = '/repos/owner/repo/issues';
    if (path === prefix && method === 'GET') {
      const page = Number(url.searchParams.get('page') ?? 1);
      faults.issuePages.push(page);
      if (faults.issuePageSize) {
        const start = (page - 1) * faults.issuePageSize;
        if (start + faults.issuePageSize < issues.length)
          response.setHeader(
            'link',
            '<' + baseUrl + prefix + '?page=' + (page + 1) + '>; rel="next"',
          );
        return send(200, issues.slice(start, start + faults.issuePageSize));
      }
      if (faults.partial)
        response.setHeader('link', '<' + baseUrl + prefix + '?page=2>; rel="next"');
      return send(200, faults.hideCreated ? issues.filter((i) => i.id === '30') : issues);
    }
    if (path === prefix && method === 'POST') {
      if (faults.rateLimitIssueReset) {
        response.setHeader('x-ratelimit-reset', faults.rateLimitIssueReset);
        return send(429, {});
      }
      const issue = {
        id: String(100 + issues.length),
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        state: 'open',
        labels: [],
        user: appUser,
        performed_via_github_app: { id: 1 },
        repository_url: baseUrl + '/repos/owner/repo',
      };
      issues.push(issue);
      if (faults.loseIssue) {
        faults.loseIssue = false;
        response.destroy();
        return;
      }
      return send(201, issue);
    }
    const commentMatch = path.match(/^\/repos\/owner\/repo\/issues\/comments\/(\d+)$/);
    if (commentMatch) {
      const comment = comments.find((c) => c.id === commentMatch[1]);
      if (!comment) return send(404, {});
      if (method === 'PATCH') comment.body = body.body;
      return send(200, comment);
    }
    const match = path.match(/^\/repos\/owner\/repo\/issues\/(\d+)(.*)$/);
    if (!match) return send(404, {});
    const issue = issues.find((i) => i.number === Number(match[1]));
    if (!issue) return send(404, {});
    const suffix = match[2];
    if (!suffix) {
      const hook = faults.beforeIssueRead;
      faults.beforeIssueRead = undefined;
      await hook?.();
      return send(200, issue);
    }
    if (suffix === '/parent') {
      const parent = issues.find((i) => i.id === parents.get(String(issue.id)));
      return send(parent ? 200 : 404, parent ?? {});
    }
    if (suffix === '/sub_issues') {
      if (faults.unsupported) return send(404, {});
      if (method === 'POST') {
        parents.set(String(body.sub_issue_id), String(issue.id));
        return send(
          201,
          issues.find((i) => i.id === String(body.sub_issue_id)),
        );
      }
      return send(
        200,
        issues.filter((i) => parents.get(String(i.id)) === issue.id),
      );
    }
    if (suffix === '/dependencies/blocked_by') {
      if (faults.unsupported) return send(404, {});
      const deps = dependencies.get(String(issue.id)) ?? new Set<string>();
      if (method === 'POST') {
        deps.add(String(body.issue_id));
        dependencies.set(String(issue.id), deps);
        return send(
          201,
          issues.find((i) => i.id === String(body.issue_id)),
        );
      }
      return send(
        200,
        issues.filter((i) => deps.has(String(i.id))),
      );
    }
    if (suffix === '/comments') {
      if (method === 'POST') {
        const comment = {
          id: String(500 + comments.length),
          body: body.body,
          user: appUser,
          performed_via_github_app: { id: 1 },
        };
        comments.push(comment);
        if (faults.loseComment) {
          faults.loseComment = false;
          response.destroy();
          return;
        }
        return send(201, comment);
      }
      return send(200, comments);
    }
    return send(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake GitHub unavailable');
  baseUrl = `http://127.0.0.1:${address.port}`;
  const parent = {
    id: '30',
    number: 1,
    title: 'Scoped parent',
    body: 'Implement scoped work',
    state: 'open',
    labels: [{ name: 'crew' }],
    repository_url: baseUrl + '/repos/owner/repo',
    user: { login: 'owner', type: 'User' },
  };
  issues.push(parent);
  const githubSettings = {
    baseUrl,
    appId: '1',
    appSlug: 'fixture-app',
    privateKeyFile: keyFile,
    apiVersion: '2026-03-10',
  };
  const acceptedDesigns = [
    {
      receiptId: 'design',
      registryRevision: 1,
      enabled: true,
      authorizedScopeIds: ['scope'],
      receipt: {
        id: 'design',
        runId: 'design-run',
        taskId: 'design-task',
        attempt: 0,
        authorMemberId: 'author',
        reviewerMemberId: 'reviewer',
        reviewerUserId: 'review-user',
        manifestDigest: hash('synthetic design'),
        decision: 'SHIP',
        proofEvidenceDigest: hash('synthetic independent proof'),
        validatedByOperatorId: 'fixture-operator',
      },
    },
  ];
  const github = new GitHubClient(
    { baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
    h.clock,
  );
  Object.assign(h.shared, {
    acceptedDesigns,
    github,
    verifyRepository: github.verifyRepository.bind(github),
  });
  for (const credential of h.shared.credentials)
    if (!credential.permissions.includes('watch')) credential.permissions.push('watch');
  const close = async () => {
    try {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      await h.close();
    }
  };
  const admit = (requestId = 'admit', token = tokens.operator) =>
    h.request(
      'admit',
      { ...envelope(requestId), scopeId: 'scope', parentIssueId: '30', parentIssueNumber: 1 },
      token,
    );
  async function bootstrap() {
    const result = await h.request('scope_put', scopeInput());
    if (result.status !== 200) throw new Error(JSON.stringify(result));
  }
  async function planning() {
    await h.request('grant_put', grantInput(), tokens.contributor);
    const session = (await h.request('host_register', registerInput(), tokens.contributor)).body;
    const inbox = (
      await h.request(
        'inbox',
        {
          contractVersion: '1.0',
          correlationId: 'inbox',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          role: 'planner',
          limit: 100,
          waitMs: 0,
        },
        tokens.contributor,
      )
    ).body;
    const invitation = (inbox.deliveries as Array<Record<string, unknown>>)[0]!;
    const claim = await h.request(
      'claim',
      {
        ...envelope('planning'),
        runId: invitation.runId,
        sessionId: session.sessionId,
        generation: session.generation,
        kind: 'planning',
        processInstanceId: 'planner-process',
        invitationMessageId: invitation.messageId,
        expectedPlanningAttempt: invitation.planningAttempt,
        designReviewReceiptId: 'design',
      },
      tokens.contributor,
    );
    if (claim.status !== 200) throw new Error(JSON.stringify(claim));
    const assignment = claim.body;
    const design = assignment.designAuthorization as Record<string, unknown>;
    const status = (
      await h.request(
        'status',
        {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: assignment.runId,
          sessionId: session.sessionId,
          generation: session.generation,
        },
        tokens.contributor,
      )
    ).body;
    const tasks = [
      {
        key: 'a',
        title: 'A',
        description: 'Build A',
        dependsOn: [],
        substantial: true,
        integration: false,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      },
      {
        key: 'b',
        title: 'B',
        description: 'Build B',
        dependsOn: ['a'],
        substantial: true,
        integration: false,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      },
      {
        key: 'integration',
        title: 'Integration',
        description: 'Integrate all work',
        dependsOn: ['a', 'b'],
        substantial: true,
        integration: true,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      },
    ];
    return {
      assignment,
      invitation,
      session,
      input: {
        ...envelope('plan'),
        runId: assignment.runId,
        sessionId: session.sessionId,
        generation: session.generation,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        planningAttempt: assignment.planningAttempt,
        expectedRevision: status.revision,
        designManifestDigest: design.manifestDigest,
        designReviewReceiptId: design.receiptId,
        expectedDesignRegistryRevision: design.registryRevision,
        tasks,
      },
    };
  }
  return {
    ...h,
    close,
    calls,
    issues,
    comments,
    parent,
    parents,
    dependencies,
    faults,
    baseUrl,
    githubSettings,
    acceptedDesigns,
    bootstrap,
    admit,
    planning,
  };
}
export type GitHubHarness = Awaited<ReturnType<typeof githubHarness>>;
