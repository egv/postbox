import { execFile } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHubClient, PipelineGitHubClient } from '../src/adapters/github';
import type { ProviderDriver } from '../src/adapters/providers/types';
import {
  SharedRunner,
  type RunnerConfiguration,
  type TurnkeyRunnerOptions,
} from '../src/adapters/shared-runner';
import { loadConfig } from '../src/config/config';
import { loadSharedFile } from '../src/config/shared-file';
import type { PoolInviteCreated, PoolJoinResult } from '../src/contracts/runner-pool';
import { FakeClock } from '../src/domain/clock';
import type { SharedConfiguration, SharedCredential } from '../src/domain/shared';
import type { ReviewFinding } from '../src/domain/wave1-types';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { buildServices } from '../src/services/container';
import { PoolInvitesService } from '../src/services/pool-invites';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { envelope, hash, paths, scopeInput, tokens } from './helpers/shared-026';

const execute = promisify(execFile);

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
      decision: 'SHIP' as const,
      proofEvidenceDigest: hash('synthetic independent proof'),
      validatedByOperatorId: 'fixture-operator',
    },
  },
];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (
    await execute(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd, shell: false },
    )
  ).stdout.trim();
}

function fakeDriver(
  id: ProviderDriver['id'],
  executeTurn: ProviderDriver['executeTurn'],
): ProviderDriver {
  return {
    id,
    detect: async () => process.execPath,
    executeTurn,
    classifyQuotaError: () => null,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

describe('Wave 2 cross-crew E2E integration (045 + 044 + 036 + 034 + 033)', () => {
  it('loads GitHubClient by default and PipelineGitHubClient when pipelineExtensions is true, enforcing cross-fork PR guards', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-wave2-gh-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const keyFile = join(root, 'app.pem');
    const replayKeyFile = join(root, 'replay.key');
    await writeFile(keyFile, pem, { mode: 0o600 });
    await writeFile(replayKeyFile, Buffer.alloc(32, 3), { mode: 0o600 });

    const tokenScopes: Array<Record<string, unknown>> = [];
    const labels = new Set<string>(['postbox', 'in-dev']);
    const prs: Array<Record<string, unknown>> = [];
    let forceForkRepoId = false;
    let baseUrl = '';

    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method ?? 'GET';
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (path === '/app' || path.startsWith('/app/installations/')) {
        const parts = req.headers.authorization?.slice(7).split('.') ?? [];
        const ok =
          parts.length === 3 &&
          verify(
            'RSA-SHA256',
            Buffer.from(`${parts[0]}.${parts[1]}`),
            publicKey,
            Buffer.from(parts[2]!, 'base64url'),
          );
        if (!ok) return send(401, {});
        if (path === '/app') return send(200, { id: 1, slug: 'fixture-app' });
        if (path === '/app/installations/10') {
          return send(200, {
            id: 10,
            app_id: 1,
            suspended_at: null,
            permissions: {
              issues: 'write',
              metadata: 'read',
              contents: 'read',
              pull_requests: 'write',
            },
          });
        }
        if (path === '/app/installations/10/access_tokens' && method === 'POST') {
          const requested = (body.permissions ?? {}) as Record<string, unknown>;
          tokenScopes.push(requested);
          return send(201, {
            token: requested.pull_requests === 'write' ? 'pipeline-token' : 'issues-token',
            expires_at: '2099-01-01T00:00:00Z',
            permissions: requested,
          });
        }
        return send(404, {});
      }

      if (path === '/repos/owner/repo/issues/1' && method === 'GET') {
        return send(200, {
          id: 30,
          number: 1,
          title: 'Add CSV export',
          body: '## Acceptance Criteria\n- Keep filters',
          state: 'open',
          labels: [...labels].map((name) => ({ name })),
          user: { login: 'issue-author', type: 'User' },
          assignees: [{ login: 'maintainer-one' }],
          repository_url: `${baseUrl}/repos/owner/repo`,
        });
      }
      if (path === '/repos/owner/repo/issues/1/comments' && method === 'GET') {
        return send(200, [
          {
            id: 501,
            body: 'Confirmed: keep current filter syntax.',
            user: { login: 'issue-author', type: 'User' },
            author_association: 'NONE',
            created_at: '2026-06-01T00:00:00Z',
          },
        ]);
      }
      if (path === '/repos/owner/repo/issues/1/labels' && method === 'POST') {
        for (const name of (body.labels as string[]) ?? []) labels.add(name);
        return send(
          200,
          [...labels].map((name) => ({ name })),
        );
      }
      if (path.startsWith('/repos/owner/repo/issues/1/labels/') && method === 'DELETE') {
        const target = decodeURIComponent(path.slice('/repos/owner/repo/issues/1/labels/'.length));
        if (!labels.has(target)) return send(404, { message: 'Not Found' });
        labels.delete(target);
        return send(200, []);
      }
      if (path.startsWith('/repos/owner/repo/collaborators/') && path.endsWith('/permission')) {
        const login = decodeURIComponent(
          path.slice('/repos/owner/repo/collaborators/'.length, -'/permission'.length),
        );
        if (login === 'maintainer-one') return send(200, { permission: 'write' });
        if (login === 'read-only-user') return send(200, { permission: 'read' });
        return send(404, {});
      }
      if (path === '/repos/owner/repo/commits/heads/postbox/run-1' && method === 'GET') {
        if (req.headers.authorization !== 'Bearer pipeline-token') return send(401, {});
        return send(200, {
          sha: 'a'.repeat(40),
          commit: { tree: { sha: 'b'.repeat(40) } },
        });
      }
      if (path === '/repos/owner/repo/pulls' && method === 'GET') {
        if (req.headers.authorization !== 'Bearer pipeline-token') return send(401, {});
        return send(200, prs);
      }
      if (path === '/repos/owner/repo/pulls' && method === 'POST') {
        if (req.headers.authorization !== 'Bearer pipeline-token') return send(401, {});
        const created = {
          number: 42,
          html_url: 'https://github.com/owner/repo/pull/42',
          head: {
            ref: body.head,
            sha: 'a'.repeat(40),
            repo: { id: forceForkRepoId ? 999 : 20 },
          },
          base: {
            ref: body.base,
            repo: { id: 20 },
          },
        };
        prs.splice(0, prs.length, created);
        return send(201, created);
      }
      if (path === '/repos/owner/repo/pulls/42' && method === 'PATCH') {
        if (req.headers.authorization !== 'Bearer pipeline-token') return send(401, {});
        return send(200, prs[0]);
      }
      return send(404, {});
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const baseJson = {
      collaborationId: 'collab-wave2',
      keyId: 'key-wave2',
      replayKeyFile,
      credentials: [
        {
          id: 'operator',
          audience: 'shared-v1',
          userId: 'operator-id',
          tokenHash: hash(tokens.operator),
          scopeIds: ['scope'],
          repositories: [{ installationId: '10', repositoryId: '20' }],
          permissions: ['operator', 'audit', 'watch'],
          roles: [],
          capabilities: [],
          workspaces: [],
          poolId: null,
          maxConcurrent: 4,
          expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: null,
        },
      ],
      acceptedDesigns,
      artifactOrigins: [],
      github: {
        baseUrl,
        appId: '1',
        appSlug: 'fixture-app',
        privateKeyFile: keyFile,
      },
    };

    const defaultCfgPath = join(root, 'shared-default.json');
    const pipelineCfgPath = join(root, 'shared-pipeline.json');
    await writeFile(defaultCfgPath, JSON.stringify(baseJson), { mode: 0o600 });
    await writeFile(
      pipelineCfgPath,
      JSON.stringify({ ...baseJson, github: { ...baseJson.github, pipelineExtensions: true } }),
      { mode: 0o600 },
    );

    const defaultLoaded = loadSharedFile(defaultCfgPath);
    expect(defaultLoaded.github).toBeInstanceOf(GitHubClient);
    expect(defaultLoaded.github).not.toBeInstanceOf(PipelineGitHubClient);
    expect(defaultLoaded.github?.syncIssueLabels).toBeUndefined();
    expect(defaultLoaded.github?.upsertPullRequest).toBeUndefined();

    const pipelineLoaded = loadSharedFile(pipelineCfgPath);
    expect(pipelineLoaded.github).toBeInstanceOf(PipelineGitHubClient);
    const client = pipelineLoaded.github as PipelineGitHubClient;
    const scope = {
      installationId: '10',
      repositoryId: '20',
      owner: 'owner',
      repository: 'repo',
    };

    const details = await client.getIssueDetails(scope, 1);
    expect(details).toMatchObject({
      id: '30',
      number: 1,
      authorLogin: 'issue-author',
      assigneeLogins: ['maintainer-one'],
    });

    const comments = await client.listIssueCommentsDetailed(scope, 1);
    expect(comments).toEqual([
      {
        id: '501',
        body: 'Confirmed: keep current filter syntax.',
        userLogin: 'issue-author',
        userType: 'User',
        authorAssociation: 'NONE',
        appCreator: false,
        createdAt: '2026-06-01T00:00:00Z',
      },
    ]);

    await client.syncIssueLabels(
      scope,
      1,
      { add: ['in-qa'], remove: ['in-dev', 'missing-label'] },
      () => {},
    );
    expect([...labels].sort()).toEqual(['in-qa', 'postbox']);

    expect(await client.checkCollaboratorStanding(scope, 'maintainer-one')).toBe(true);
    expect(await client.checkCollaboratorStanding(scope, 'read-only-user')).toBe(false);
    expect(await client.checkCollaboratorStanding(scope, 'unknown-user')).toBe(false);
    expect(await client.checkCollaboratorStanding(scope, '../bad-login')).toBe(false);

    const revision = await client.getIntegrationRevision(scope, 'postbox/run-1');
    expect(revision).toEqual({ headSha: 'a'.repeat(40), treeSha: 'b'.repeat(40) });
    expect(tokenScopes).toContainEqual({
      issues: 'write',
      metadata: 'read',
      contents: 'read',
      pull_requests: 'write',
    });

    const createdPr = await client.upsertPullRequest(scope, {
      title: 'Deliver CSV export',
      body: 'Closes #1',
      headBranch: 'postbox/run-1',
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
    });
    expect(createdPr).toEqual({
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      headBranch: 'postbox/run-1',
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
    });
    expect(await client.listPullRequests(scope, 'postbox/run-1', 'main')).toEqual([createdPr]);

    forceForkRepoId = true;
    await expect(
      client.upsertPullRequest(scope, {
        title: 'Forked PR',
        body: 'Should reject',
        headBranch: 'postbox/run-1',
        headSha: 'a'.repeat(40),
        baseBranch: 'main',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('drives an admitted GitHub issue across turnkey PM, needs-author Q&A, Dev, Reviewer, QA-only pool runner (with REVIEWER_MODIFIED_TREE recovery), and verified PR delivery', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-wave2-e2e-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    // 1. Real bare Git repository with main branch.
    const seedRepo = join(root, 'seed-repo');
    const remoteUrl = join(root, 'remote.git');
    await mkdir(seedRepo, { recursive: true });
    await git(seedRepo, 'init', '-b', 'main');
    await writeFile(join(seedRepo, 'README.md'), '# Postbox Demo\n');
    await git(seedRepo, 'add', '.');
    await git(seedRepo, 'commit', '-m', 'Initial commit');
    await git(root, 'clone', '--bare', seedRepo, remoteUrl);

    // 2. Artifact HTTP server for turnkey source & evidence bundles.
    const artifacts = new Map<string, Buffer | string>();
    const artifactServer = createServer((req, res) => {
      const item = artifacts.get(decodeURI(req.url ?? ''));
      res.statusCode = item === undefined ? 404 : 200;
      res.end(item);
    });
    artifactServer.listen(0, '127.0.0.1');
    await once(artifactServer, 'listening');
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          artifactServer.closeAllConnections();
          artifactServer.close(() => resolve());
        }),
    );
    const artifactOrigin = `http://127.0.0.1:${(artifactServer.address() as AddressInfo).port}`;

    // 3. Real PipelineGitHubClient backed by local GitHub App HTTP server + bare Git remote readback.
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const clock = new FakeClock();
    const issues: Array<Record<string, unknown>> = [
      {
        id: '30',
        number: 1,
        title: 'Add filtered CSV export',
        body: '## Acceptance Criteria\n- Export preserves active query filters\n- Empty result retains CSV header',
        state: 'open',
        labels: [{ name: 'postbox' }],
        user: { login: 'alice-author', type: 'User' },
        assignees: [],
        repository_url: 'http://127.0.0.1/repos/owner/repo',
      },
    ];
    const comments: Array<Record<string, unknown>> = [];
    const parents = new Map<string, string>();
    const pullRequests: Array<Record<string, unknown>> = [];

    let ghBaseUrl = '';
    const ghServer = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', ghBaseUrl || 'http://127.0.0.1');
      const path = url.pathname;
      const method = req.method ?? 'GET';
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (path === '/app' || path.startsWith('/app/installations/')) {
        const parts = req.headers.authorization?.slice(7).split('.') ?? [];
        const ok =
          parts.length === 3 &&
          verify(
            'RSA-SHA256',
            Buffer.from(`${parts[0]}.${parts[1]}`),
            publicKey,
            Buffer.from(parts[2]!, 'base64url'),
          );
        if (!ok) return send(401, {});
        if (path === '/app') return send(200, { id: 1, slug: 'fixture-app' });
        if (path === '/app/installations/10') {
          return send(200, {
            id: 10,
            app_id: 1,
            suspended_at: null,
            permissions: {
              issues: 'write',
              metadata: 'read',
              contents: 'read',
              pull_requests: 'write',
            },
          });
        }
        if (path === '/app/installations/10/access_tokens' && method === 'POST') {
          const requested = (body.permissions ?? {}) as Record<string, unknown>;
          return send(201, {
            token: 'gh-install-token',
            expires_at: '2099-01-01T00:00:00Z',
            permissions: requested,
          });
        }
        return send(404, {});
      }

      if (req.headers.authorization !== 'Bearer gh-install-token') return send(401, {});

      const repoPayload = {
        id: 20,
        name: 'repo',
        owner: { login: 'owner' },
        full_name: 'owner/repo',
      };
      if (path === '/installation/repositories') {
        return send(200, { repositories: [repoPayload] });
      }
      if (path === '/repos/owner/repo') {
        return send(200, repoPayload);
      }

      const commitMatch = path.match(/^\/repos\/owner\/repo\/commits\/heads\/(.+)$/);
      if (commitMatch && method === 'GET') {
        const branch = commitMatch[1]!
          .split('/')
          .map((part) => decodeURIComponent(part))
          .join('/');
        try {
          const headSha = await git(remoteUrl, 'rev-parse', `refs/heads/${branch}`);
          const treeSha = await git(remoteUrl, 'rev-parse', `refs/heads/${branch}^{tree}`);
          return send(200, { sha: headSha, commit: { tree: { sha: treeSha } } });
        } catch {
          return send(404, {});
        }
      }

      if (path === '/repos/owner/repo/pulls' && method === 'GET') {
        const headParam = url.searchParams.get('head') ?? '';
        const baseParam = url.searchParams.get('base') ?? '';
        const matching = pullRequests.filter((pr) => {
          const head = pr.head as { ref: string };
          const base = pr.base as { ref: string };
          return `owner:${head.ref}` === headParam && base.ref === baseParam;
        });
        return send(200, matching);
      }
      if (path === '/repos/owner/repo/pulls' && method === 'POST') {
        const headBranch = String(body.head);
        const headSha = await git(remoteUrl, 'rev-parse', `refs/heads/${headBranch}`);
        const pr = {
          number: 77,
          title: body.title,
          body: body.body,
          html_url: 'https://github.com/owner/repo/pull/77',
          head: { ref: headBranch, sha: headSha, repo: { id: 20 } },
          base: { ref: body.base, repo: { id: 20 } },
        };
        pullRequests.push(pr);
        return send(201, pr);
      }
      const prPatch = path.match(/^\/repos\/owner\/repo\/pulls\/(\d+)$/);
      if (prPatch && method === 'PATCH') {
        const pr = pullRequests.find((item) => item.number === Number(prPatch[1]));
        if (!pr) return send(404, {});
        pr.title = body.title;
        pr.body = body.body;
        return send(200, pr);
      }

      if (path === '/repos/owner/repo/issues' && method === 'GET') {
        return send(200, issues);
      }
      if (path === '/repos/owner/repo/issues' && method === 'POST') {
        const created = {
          id: String(100 + issues.length),
          number: issues.length + 1,
          title: body.title,
          body: body.body,
          state: 'open',
          labels: Array.isArray(body.labels)
            ? (body.labels as string[]).map((name) => ({ name }))
            : [],
          user: { login: 'fixture-app[bot]', type: 'Bot' },
          performed_via_github_app: { id: 1 },
          repository_url: `${ghBaseUrl}/repos/owner/repo`,
        };
        issues.push(created);
        return send(201, created);
      }

      const commentById = path.match(/^\/repos\/owner\/repo\/issues\/comments\/(\d+)$/);
      if (commentById) {
        const found = comments.find((c) => c.id === commentById[1]);
        if (!found) return send(404, {});
        if (method === 'PATCH') found.body = body.body;
        return send(200, found);
      }

      const issueMatch = path.match(/^\/repos\/owner\/repo\/issues\/(\d+)(.*)$/);
      if (issueMatch) {
        const issue = issues.find((item) => item.number === Number(issueMatch[1]));
        if (!issue) return send(404, {});
        const suffix = issueMatch[2] ?? '';
        if (!suffix && method === 'GET') return send(200, issue);
        if (!suffix && method === 'PATCH') {
          if (body.title !== undefined) issue.title = body.title;
          if (body.body !== undefined) issue.body = body.body;
          if (body.state !== undefined) issue.state = body.state;
          return send(200, issue);
        }
        if (suffix === '/parent' && method === 'GET') {
          const parent = issues.find((item) => item.id === parents.get(String(issue.id)));
          return send(parent ? 200 : 404, parent ?? {});
        }
        if (suffix === '/sub_issues') {
          if (method === 'POST') {
            parents.set(String(body.sub_issue_id), String(issue.id));
            return send(
              201,
              issues.find((item) => item.id === String(body.sub_issue_id)),
            );
          }
          return send(
            200,
            issues.filter((item) => parents.get(String(item.id)) === issue.id),
          );
        }
        if (suffix === '/dependencies/blocked_by') {
          return send(method === 'POST' ? 201 : 200, method === 'POST' ? {} : []);
        }
        if (suffix === '/comments') {
          if (method === 'GET') {
            return send(
              200,
              comments.filter((c) => c.issueNumber === issue.number),
            );
          }
          if (method === 'POST') {
            const comment = {
              id: String(500 + comments.length),
              issueNumber: issue.number,
              body: body.body,
              user: { login: 'fixture-app[bot]', type: 'Bot' },
              author_association: 'NONE',
              performed_via_github_app: { id: 1 },
              created_at: clock.now().toISOString(),
            };
            comments.push(comment);
            return send(201, comment);
          }
        }
        if (suffix === '/labels' && method === 'POST') {
          const existing = issue.labels as Array<{ name: string }>;
          for (const add of (body.labels as string[]) ?? []) {
            if (!existing.some((entry) => entry.name === add)) existing.push({ name: add });
          }
          return send(200, existing);
        }
        if (suffix.startsWith('/labels/') && method === 'DELETE') {
          const target = decodeURIComponent(suffix.slice('/labels/'.length));
          const existing = issue.labels as Array<{ name: string }>;
          const idx = existing.findIndex((entry) => entry.name === target);
          if (idx === -1) return send(404, {});
          existing.splice(idx, 1);
          return send(200, existing);
        }
      }

      if (path.startsWith('/repos/owner/repo/collaborators/')) {
        return send(404, {});
      }
      return send(404, {});
    });

    ghServer.listen(0, '127.0.0.1');
    await once(ghServer, 'listening');
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          ghServer.closeAllConnections();
          ghServer.close(() => resolve());
        }),
    );
    ghBaseUrl = `http://127.0.0.1:${(ghServer.address() as AddressInfo).port}`;
    issues[0]!.repository_url = `${ghBaseUrl}/repos/owner/repo`;

    const githubClient = new PipelineGitHubClient(
      {
        baseUrl: ghBaseUrl,
        appId: '1',
        appSlug: 'fixture-app',
        privateKey: pem,
      },
      clock,
    );

    // 4. SQLite store + SharedConfiguration + PoolInvitesService + Fastify coordinator.
    const dbPath = join(root, 'e2e.sqlite');
    const database = new Database(dbPath);
    const store = new SqliteStore(dbPath, () => database);
    cleanups.push(() => store.close());

    const operatorCredential: SharedCredential = {
      id: 'operator',
      audience: 'shared-v1',
      userId: 'operator-id',
      tokenHash: hash(tokens.operator),
      scopeIds: ['scope'],
      repositories: [{ installationId: '10', repositoryId: '20' }],
      permissions: ['operator', 'audit', 'watch'],
      roles: [],
      capabilities: [],
      workspaces: [],
      poolId: null,
      maxConcurrent: 4,
      expiresAt: '2027-01-01T00:00:00.000Z',
      revokedAt: null,
    };
    const shared: SharedConfiguration = {
      collaborationId: 'wave2-e2e',
      keyId: 'wave2-key',
      replayKey: Buffer.alloc(32, 9),
      credentials: [operatorCredential],
      acceptedDesigns,
      artifactOrigins: [artifactOrigin],
      github: githubClient,
      verifyRepository: githubClient.verifyRepository.bind(githubClient),
    };

    const config = loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared);
    const services = buildServices(config, store, clock);
    const app = buildApp(services);

    const githubIdentities: Record<string, { githubUserId: string; githubLogin: string }> = {
      'pm-gh-token': { githubUserId: '1001', githubLogin: 'pm-contributor' },
      'dev-gh-token': { githubUserId: '1002', githubLogin: 'dev-contributor' },
      'rev-gh-token': { githubUserId: '1003', githubLogin: 'rev-contributor' },
      'qa-gh-token': { githubUserId: '1004', githubLogin: 'qa-contributor' },
    };

    let coordinatorUrl = 'http://127.0.0.1:0';
    const invites = new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/releases',
      database,
      clock,
      store,
      bus: services.bus,
      wakeup: services.wakeup,
      shared,
      publicationRemote: () => remoteUrl,
      publicationBaseBranch: 'main',
      verifyGitHubIdentity: async (token) => githubIdentities[token] ?? null,
    });
    registerPoolJoinRoutes(app, invites);
    coordinatorUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await app.close();
    });

    const postJson = async (url: string, payload: unknown, bearer?: string) => {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
        payload: payload as Record<string, unknown>,
      });
      return { status: res.statusCode, body: res.json<Record<string, unknown>>(), raw: res.body };
    };

    // Provision scope with eligibleLabel 'postbox', baseBranch 'main', qaStage 'required'.
    const scoped = await postJson(
      paths.scope_put!,
      {
        ...scopeInput(),
        eligibleLabel: 'postbox',
        baseBranch: 'main',
        qaStage: 'required',
        requiredChecks: ['unit'],
      },
      tokens.operator,
    );
    expect(scoped.status, scoped.raw).toBe(200);

    // Enroll 4 independent contributors via /v1/shared/invites + /v1/shared/join:
    // PM, Dev, Reviewer, and QA-only!
    async function enrollContributor(
      label: string,
      allowedRoles: Array<'pm' | 'dev' | 'reviewer' | 'qa'>,
      ghToken: string,
      provider: 'claude-code' | 'codex',
    ): Promise<PoolJoinResult> {
      const created = await postJson(
        '/v1/shared/invites',
        {
          repoScope: 'owner/repo',
          allowedRoles,
          maxUses: 1,
          expiresInSeconds: 3600,
        },
        tokens.operator,
      );
      expect(created.status, created.raw).toBe(201);
      const { inviteCode } = created.body as unknown as PoolInviteCreated;
      const joined = await postJson('/v1/shared/join', {
        inviteCode,
        githubToken: ghToken,
        hostId: `${label}-host`,
        hostLabel: `${label.toUpperCase()} Host`,
        providers: [provider],
        maxSlots: 1,
        ramAvailableMb: 8192,
      });
      expect(joined.status, joined.raw).toBe(201);
      return joined.body as unknown as PoolJoinResult;
    }

    const pmJoin = await enrollContributor('pm', ['pm'], 'pm-gh-token', 'claude-code');
    const devJoin = await enrollContributor('dev', ['dev'], 'dev-gh-token', 'claude-code');
    const revJoin = await enrollContributor('rev', ['reviewer'], 'rev-gh-token', 'codex');
    const qaJoin = await enrollContributor('qa', ['qa'], 'qa-gh-token', 'codex');
    const tenantId = qaJoin.grant.tenantId;

    expect(qaJoin.config.roles).toEqual([]);
    expect(qaJoin.config.capabilities).toEqual(['qa']);

    // Ensure Dev & Reviewer grants include 'typescript' capability so task capabilities match.
    for (const joined of [devJoin, revJoin]) {
      const grant = store.getSharedGrant(tenantId, 'scope', joined.grant.poolId)!;
      store.putSharedGrant({ ...grant, capabilities: [...grant.capabilities, 'typescript'] });
      const cred = shared.credentials.find((c) => c.poolId === joined.grant.poolId)!;
      cred.capabilities.push('typescript');
    }

    const publishArtifacts: NonNullable<TurnkeyRunnerOptions['publishArtifacts']> = async (
      source,
    ) => {
      const prefix = `/work/${source.reviewedSha}`;
      for (const [filePath, bytes] of source.files) {
        artifacts.set(`${prefix}/${filePath}`, bytes);
      }
      artifacts.set(`${prefix}/manifest.json`, source.manifest);
      artifacts.set(`${prefix}/evidence.json`, source.evidence);
      return {
        sourceUri: `${artifactOrigin}${prefix}/manifest.json`,
        evidenceUri: `${artifactOrigin}${prefix}/evidence.json`,
      };
    };

    const runners: SharedRunner[] = [];
    cleanups.push(async () => {
      await Promise.all(runners.map((r) => r.stop()));
    });

    async function createTurnkeyRunner(
      label: string,
      joined: PoolJoinResult,
      driver: ProviderDriver,
      extraCapabilities: string[] = [],
      acceptedDesignReceiptId?: string,
    ) {
      const postboxHome = join(root, `home-${label}`);
      await mkdir(postboxHome, { recursive: true });
      const credentialFile = join(postboxHome, 'credential');
      await writeFile(credentialFile, joined.runnerToken, { mode: 0o600 });
      const profileRoles: RunnerConfiguration['profiles'][number]['role'][] = [
        ...joined.config.roles,
        ...(joined.config.capabilities.includes('qa') ? (['qa'] as const) : []),
      ];
      const runnerConfig: RunnerConfiguration = {
        coordinatorUrl,
        credentialFile,
        scopeId: joined.scopeId,
        hostId: joined.config.hostId,
        agentId: `postbox-${joined.config.hostId}`,
        capabilities: [...joined.config.capabilities, ...extraCapabilities],
        maxConcurrent: joined.config.maxSlots,
        workspaces: joined.workspaces.map((ws, index) => ({
          ...ws,
          root: join(postboxHome, 'worktrees', 'owner', 'repo', `slot-${index + 1}`),
        })),
        artifactOrigins: [artifactOrigin],
        ...(acceptedDesignReceiptId ? { acceptedDesignReceiptId } : {}),
        profiles: profileRoles.map((role) => ({
          role,
          provider: driver.id,
          transport: 'cli',
          executable: process.execPath,
          args: [],
          allowedEnvKeys: [],
        })),
      };
      const instance = new SharedRunner(runnerConfig, {
        now: () => clock.now().getTime(),
        turnkey: {
          postboxHome,
          repoScope: 'owner/repo',
          remoteUrl,
          baseBranch: 'main',
          driver,
          publishArtifacts,
        },
      });
      runners.push(instance);
      return instance;
    }

    // 5. Admit GitHub issue #1!
    const admitted = await postJson(
      paths.admit!,
      {
        ...envelope('admit-issue-1'),
        scopeId: 'scope',
        parentIssueId: '30',
        parentIssueNumber: 1,
      },
      tokens.operator,
    );
    expect(admitted.status, admitted.raw).toBe(200);
    const runId = String(admitted.body.runId);

    // 6. Ask a Class C question on GitHub -> pauses run with needs-author label -> author answers -> sync resumes!
    const asked = await postJson(
      '/v1/shared/questions/ask',
      {
        ...envelope('ask-delimiter'),
        runId,
        reasonCategory: 'user_behavior_scope',
        impactedBoundary: 'CSV delimiter format',
        question: 'Should CSV export always use comma delimiters or respect locale semicolons?',
        numberedQuestions: ['Always comma (RFC 4180) or locale-dependent delimiter?'],
      },
      tokens.operator,
    );
    expect(asked.status, asked.raw).toBe(200);
    expect((issues[0]!.labels as Array<{ name: string }>).map((l) => l.name)).toContain(
      'needs-author',
    );
    expect(
      comments.some((c) => typeof c.body === 'string' && c.body.includes('<!-- postbox-question:')),
    ).toBe(true);

    // Issue author posts answer comment on GitHub.
    comments.push({
      id: '601',
      issueNumber: 1,
      body: 'Always comma (RFC 4180).',
      user: { login: 'alice-author', type: 'User' },
      author_association: 'NONE',
      created_at: clock.now().toISOString(),
    });

    const synced = await postJson(
      '/v1/shared/questions/sync',
      {
        ...envelope('sync-delimiter-answer'),
        runId,
      },
      tokens.operator,
    );
    expect(synced.status, synced.raw).toBe(200);
    expect(synced.body).toMatchObject({
      ownerNeeded: false,
      questions: [{ status: 'answered' }],
    });
    expect((issues[0]!.labels as Array<{ name: string }>).map((l) => l.name)).not.toContain(
      'needs-author',
    );

    // 7. Turnkey PM runner claims planning, sees Class C decision in context, and submits plan.
    let pmPrompt = '';
    const pmRunner = await createTurnkeyRunner(
      'pm',
      pmJoin,
      fakeDriver('claude-code', async ({ prompt }) => {
        pmPrompt = prompt;
        return {
          kind: 'completed',
          sessionId: null,
          outcome: {
            tasks: [
              {
                key: 'csv-export',
                title: 'Implement filtered CSV export',
                description: 'Implement RFC 4180 comma-delimited filtered export',
                dependsOn: [],
                role: 'worker',
                capabilities: ['typescript'],
                reviewCapabilities: ['typescript'],
                substantial: true,
                integration: true,
              },
            ],
          },
        };
      }),
      [],
      'design',
    );
    await pmRunner.step();
    await pmRunner.settle();
    expect(pmPrompt).toContain('Add filtered CSV export');
    const tasks = store.listTasks(runId);
    expect(tasks).toHaveLength(1);
    const taskId = tasks[0]!.id;

    // Project child issue & stage label on GitHub.
    const projectedPlan = await postJson(
      paths.reconcile!,
      { ...envelope('reconcile-plan'), runId },
      tokens.operator,
    );
    expect(projectedPlan.status, projectedPlan.raw).toBe(200);
    expect((issues[0]!.labels as Array<{ name: string }>).map((l) => l.name)).toContain('in-dev');

    // 8. Turnkey Dev runner implements feature, records Class B tactical decision, commits, and publishes artifacts.
    const workerDecision = {
      what: 'Stream CSV rows in 1000-row chunks',
      why: 'Avoids buffering large filtered exports in memory while preserving RFC 4180 output.',
      alternative: 'Buffer full CSV string in memory',
    };
    let workerCommitSha = '';
    const devRunner = await createTurnkeyRunner(
      'dev',
      devJoin,
      fakeDriver('claude-code', async ({ cwd }) => {
        await writeFile(
          join(cwd, 'export-csv.ts'),
          'export const exportCsv = (rows: string[][]) => ["id,name", ...rows.map((r) => r.join(","))].join("\\n");\n',
        );
        await git(cwd, 'add', 'export-csv.ts');
        await git(cwd, 'commit', '-m', 'feat: add filtered CSV export');
        workerCommitSha = await git(cwd, 'rev-parse', 'HEAD');
        return {
          kind: 'completed',
          sessionId: 'dev-session-1',
          outcome: {
            outcome: 'completed',
            checks: [{ name: 'unit', status: 'pass' }],
            decisions: [workerDecision],
          },
        };
      }),
      ['typescript'],
    );
    await devRunner.step();
    // Peer preparation completes in the background; the next supervisor turn claims.
    await devRunner.settle();
    await devRunner.step();
    await devRunner.settle();
    expect(store.getTask(tenantId, taskId)?.state).toBe('completed');

    // 9. Turnkey Reviewer runner reviews detached checkout, submits SHIP with out-of-diff deferred P2 finding, and publishes postbox/run-<runId>.
    const deferredFinding: ReviewFinding = {
      id: 'finding-legacy-tsv',
      severity: 'P2',
      filePath: 'README.md',
      line: 1,
      inDiff: false,
      title: 'Document legacy TSV deprecation timeline',
      detail: 'Existing README still omits the deprecation schedule for legacy TSV exports.',
      disposition: 'deferred',
    };
    const revRunner = await createTurnkeyRunner(
      'rev',
      revJoin,
      fakeDriver('codex', async ({ cwd }) => {
        expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(workerCommitSha);
        return {
          kind: 'completed',
          sessionId: null,
          outcome: {
            decision: 'SHIP',
            feedback: 'Clean RFC 4180 implementation; deferring README note.',
            findings: [deferredFinding],
          },
        };
      }),
      ['typescript'],
    );
    await revRunner.step();
    await revRunner.settle();
    expect(await git(remoteUrl, 'rev-parse', `refs/heads/postbox/run-${runId}`)).toBe(
      workerCommitSha,
    );

    // 10. Reconcile reads integration revision via PipelineGitHubClient and transitions run into QA (`in_qa` + `in-qa` label).
    const enterQa = await postJson(
      paths.reconcile!,
      { ...envelope('reconcile-enter-qa'), runId },
      tokens.operator,
    );
    expect(enterQa.status, enterQa.raw).toBe(200);
    expect(store.getSharedRun(tenantId, runId)).toMatchObject({
      stage: 'in_qa',
      qaState: 'in_qa',
      reviewedIntegrationSha: workerCommitSha,
    });
    expect((issues[0]!.labels as Array<{ name: string }>).map((l) => l.name)).toContain('in-qa');

    // 11. Turnkey QA-only runner claims QA at reviewedIntegrationSha:
    //     - Turn 1 accidentally writes an untracked file -> rejected locally with REVIEWER_MODIFIED_TREE!
    //     - Turn 2 receives REVIEWER_MODIFIED_TREE correction prompt, leaves tree clean, and submits QA_PASS!
    let qaTurns = 0;
    const qaPrompts: string[] = [];
    const qaRunner = await createTurnkeyRunner(
      'qa',
      qaJoin,
      fakeDriver('codex', async ({ cwd, role, prompt }) => {
        qaTurns++;
        qaPrompts.push(prompt);
        expect(role).toBe('qa');
        expect(await git(cwd, 'rev-parse', 'HEAD')).toBe(workerCommitSha);
        if (qaTurns === 1) {
          await writeFile(join(cwd, 'qa-temp.log'), 'accidental scratch file\n');
          return {
            kind: 'completed',
            sessionId: null,
            outcome: {
              verdict: 'QA_PASS',
              criteriaChecks: [
                {
                  criterion: 'Export preserves active query filters',
                  passed: true,
                  evidence: 'Verified filtered rows match query predicate',
                },
              ],
              commandEvidence: [
                { command: 'npm test', exitCode: 0, evidence: 'All unit tests green' },
              ],
              findings: [],
            },
          };
        }
        expect(await git(cwd, 'status', '--porcelain')).toBe('');
        return {
          kind: 'completed',
          sessionId: null,
          outcome: {
            verdict: 'QA_PASS',
            criteriaChecks: [
              {
                criterion: 'Export preserves active query filters',
                passed: true,
                evidence: 'Verified filtered rows match query predicate',
              },
              {
                criterion: 'Empty result retains CSV header',
                passed: true,
                evidence: 'Verified exportCsv([]) === "id,name"',
              },
            ],
            commandEvidence: [
              { command: 'npm test', exitCode: 0, evidence: 'All 42 acceptance assertions passed' },
            ],
            findings: [],
          },
        };
      }),
    );

    await qaRunner.step();
    await qaRunner.settle();
    expect(qaTurns).toBe(1);
    expect(qaRunner.events).toContainEqual(
      expect.objectContaining({
        event: 'provider_result_rejected',
        code: 'REVIEWER_MODIFIED_TREE',
      }),
    );
    expect(store.getSharedRun(tenantId, runId)?.qaState).toBe('in_qa');

    clock.advanceMs(19_000);
    await qaRunner.step();
    await qaRunner.settle();
    expect(qaTurns).toBe(2);
    expect(qaPrompts[1]).toContain('REVIEWER_MODIFIED_TREE');
    expect(store.getSharedRun(tenantId, runId)?.qaState).toBe('passed');

    // 12. Final reconcile delivers deferred P2 follow-up issue + single verified PR + pr-ready stage label!
    const delivered = await postJson(
      paths.reconcile!,
      { ...envelope('reconcile-deliver-pr'), runId },
      tokens.operator,
    );
    expect(delivered.status, delivered.raw).toBe(200);

    const finalMeta = store.getSharedRun(tenantId, runId)!;
    const finalRun = store.getCrewRun(tenantId, runId)!;
    expect(finalRun.state).toBe('done');
    expect(finalMeta.stage).toBe('delivered');
    expect(finalMeta.deliveryPr).toMatchObject({
      prNumber: 77,
      prUrl: 'https://github.com/owner/repo/pull/77',
      headBranch: `postbox/run-${runId}`,
      headSha: workerCommitSha,
      baseBranch: 'main',
    });
    expect(pullRequests).toHaveLength(1);
    const prBody = String(pullRequests[0]!.body);
    expect(prBody).toContain('Closes #1');
    expect(prBody).toContain('Always comma \\(RFC 4180\\)');
    expect(prBody).toContain('Stream CSV rows in 1000-row chunks');
    expect(prBody).toContain('QA_PASS');
    expect((issues[0]!.labels as Array<{ name: string }>).map((l) => l.name)).toContain('pr-ready');
    // Parent issue (#1) + projected subtask (#2) + deferred P2 follow-up issue (#3)
    expect(issues.some((issue) => String(issue.title).includes('Document legacy TSV'))).toBe(true);
  }, 35_000);
});
