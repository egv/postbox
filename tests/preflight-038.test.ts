import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/config';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { PreflightReportSchema, type PreflightReport } from '../src/contracts/preflight-charter';
import { FakeClock } from '../src/domain/clock';
import { buildApp } from '../src/http/app';
import { createMcpServer } from '../src/mcp/server';
import { buildServices } from '../src/services/container';
import { FakeProjectResolver, type ProjectResolver } from '../src/services/project-resolver';
import { FakeSpawner } from '../src/services/spawner';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { callTool, callToolExpectError } from './contract/harness';

const caller = { tenantId: 'default', actorId: 'operator' };
const roots: string[] = [];
const closers: Array<() => void | Promise<void>> = [];
const headers = { 'x-postbox-actor': caller.actorId };
const preflight = '/v1/crew/runs/preflight';

function git(path: string, ...args: string[]): string {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
}

function write(repo: string, path: string, text: string): void {
  const file = join(repo, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function commitFixture(repo: string, message: string): void {
  git(
    repo,
    '-c',
    'user.name=Postbox Test',
    '-c',
    'user.email=example@example.invalid',
    'commit',
    '--quiet',
    '--no-gpg-sign',
    '-m',
    message,
  );
}

function repository(files: Record<string, string> = {}): string {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'postbox-preflight-'));
  roots.push(repo);
  git(repo, 'init', '--quiet', '-b', 'main');
  write(repo, 'README.md', '# Demo\n');
  for (const [path, body] of Object.entries(files)) write(repo, path, body);
  git(repo, 'add', '.');
  commitFixture(repo, 'fixture');
  return repo;
}

async function harness(
  repo: string,
  env: NodeJS.ProcessEnv = {},
  projectResolver: ProjectResolver = new FakeProjectResolver({ [repo]: 'bb-project' }),
) {
  const db = new Database(':memory:');
  const store = new SqliteStore(':memory:', () => db);
  closers.unshift(() => store.close());
  const spawner = new FakeSpawner();
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local', POSTBOX_MAX_WORKERS: '7', ...env }),
    store,
    new FakeClock(),
    spawner,
    undefined,
    undefined,
    projectResolver,
  );
  const app = buildApp(services);
  closers.unshift(() => app.close());
  const server = createMcpServer(services, caller);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'preflight-test', version: '1.0.0' });
  await client.connect(clientTransport);
  closers.unshift(() => client.close());
  const changes = () => db.prepare('SELECT total_changes()').pluck().get();
  const request = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: preflight, headers, payload });
  return { store, app, spawner, client, request, changes, services };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('preflight request and transport parity (038)', () => {
  it('publishes the request and response through OpenAPI', () => {
    expect(buildOpenApiDocument()).toMatchObject({
      paths: {
        '/crew/runs/preflight': {
          post: {
            requestBody: {
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/PreflightRequest' } },
              },
            },
            responses: {
              '200': {
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/PreflightReport' } },
                },
              },
            },
          },
        },
      },
    });
  });

  it('resolves a valid plan with no SQLite writes, Git index writes, or agent launches', async () => {
    const repo = repository({
      '.postbox/crew.yaml':
        'maxParallelWorkers: 3\nstacks: [go]\nroles:\n  worker:\n    provider: codex\n    model: gpt-6\n    reasoningLevel: high\n',
    });
    const h = await harness(repo);
    const template = readFileSync(
      new URL('../skills/postbox-issue/references/issue-template.md', import.meta.url),
      'utf8',
    );
    const draft = [
      'Operators cannot tell when a shared checkout is dirty before starting a crew.',
      '- [ ] A clean checkout shows ready.\n- [ ] A dirty checkout shows a warning.',
      'Automated cleanup and changes to worktree isolation.',
      '`src/services/preflight.ts`',
    ];
    const body = (template.match(/^## .+$/gm) ?? [])
      .map((heading, index) => `${heading}\n\n${draft[index] ?? ''}`)
      .join('\n\n');
    const input = { repoPath: repo, issueBody: body, strictIssueSections: true };
    const before = h.changes();
    const index = readFileSync(join(repo, '.git/index'));
    const http = await h.request(input);
    expect(http.statusCode).toBe(200);
    const report: unknown = http.json();
    expect(Value.Check(PreflightReportSchema, report)).toBe(true);
    expect(report).toMatchObject({
      ready: true,
      passed: true,
      ownerNeeded: false,
      checks: [],
      estimatedTaskCount: 2,
      resolvedConfig: {
        bbProject: 'bb-project',
        clean: true,
        maxParallelWorkers: 3,
        capacity: { live: 0, maxWorkers: 7 },
        roles: expect.arrayContaining([
          {
            key: 'worker',
            kind: 'worker',
            provider: 'codex',
            model: 'gpt-6',
            reasoningLevel: 'high',
          },
        ]),
      },
      charter: { stackName: 'go', renderedMarkdown: expect.stringContaining('Go') },
    });
    expect(await callTool<PreflightReport>(h.client, 'crew_preflight', input)).toEqual(report);
    expect(await callTool<PreflightReport>(h.client, 'postbox_crew_preflight', input)).toEqual(
      report,
    );
    expect(h.changes()).toBe(before);
    expect(h.store.listCrewRuns(caller.tenantId)).toEqual([]);
    expect(readFileSync(join(repo, '.git/index'))).toEqual(index);
    expect(h.spawner.requests).toEqual([]);
  });

  it('requires an acting caller and rejects unknown input fields on both transports', async () => {
    const repo = repository();
    const h = await harness(repo);
    const input = { repoPath: repo, extraField: true };
    const http = await h.request(input);
    expect(http.statusCode).toBe(400);
    expect(http.json()).toMatchObject(await callToolExpectError(h.client, 'crew_preflight', input));
    const anonymous = await h.app.inject({
      method: 'POST',
      url: preflight,
      payload: { repoPath: repo },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('resolves built-in roles for a tenant without seeding anything', async () => {
    const repo = repository();
    const h = await harness(repo);
    const tenant = { tenantId: 'unseeded-tenant', actorId: 'operator' };
    const before = h.changes();
    const elapsed: number[] = [];
    for (let index = 0; index < 3; index++) {
      const started = performance.now();
      const result = await h.services.preflight.run(tenant, { repoPath: repo });
      elapsed.push(performance.now() - started);
      expect(result.resolvedConfig?.roles.map(({ key }) => key)).toEqual([
        'planner',
        'reviewer',
        'worker',
      ]);
    }
    expect(elapsed.sort((a, b) => a - b)[1]).toBeLessThan(100);
    expect(h.store.listRoleDefinitions(tenant.tenantId)).toEqual([]);
    expect(h.changes()).toBe(before);
  });

  it('checks a clean checkout with an index listing larger than 2 MiB', async () => {
    const repo = repository();
    const blob = git(repo, 'rev-parse', 'HEAD:README.md');
    // Skip-worktree entries give us a large valid index without materializing thousands of files.
    const directory = `${'x'.repeat(230)}/`.repeat(6);
    const paths = Array.from({ length: 1_600 }, (_, index) => `${directory}${index}.md`);
    const entries = paths.map((path) => `100644 ${blob}\t${path}\n`).join('');
    expect(Buffer.byteLength(entries)).toBeGreaterThan(2 * 1024 * 1024);
    execFileSync('git', ['-C', repo, 'update-index', '--index-info'], { input: entries });
    execFileSync('git', ['-C', repo, 'update-index', '--skip-worktree', '--stdin'], {
      input: paths.join('\n') + '\n',
    });
    commitFixture(repo, 'large index fixture');
    const index = readFileSync(join(repo, '.git/index'));
    const h = await harness(repo);
    expect((await h.request({ repoPath: repo })).json()).toMatchObject({
      ready: true,
      checks: [],
      resolvedConfig: { clean: true, baseSha: git(repo, 'rev-parse', 'HEAD') },
    });
    expect(readFileSync(join(repo, '.git/index')).equals(index)).toBe(true);
  });

  it('reports invalid file config and unsafe effective model pins as mechanical blockers', async () => {
    const repo = repository();
    const h = await harness(repo, { MODEL_WORKER: '--invalid' });
    expect((await h.request({ repoPath: repo })).json()).toMatchObject({
      ready: false,
      ownerNeeded: false,
      checks: [{ code: 'PREFLIGHT_ROLE_INVALID', section: 'worker', severity: 'blocking' }],
    });
    write(repo, '.postbox/crew.yaml', 'roles: []\n');
    expect((await h.request({ repoPath: repo })).json()).toMatchObject({
      ready: false,
      ownerNeeded: false,
      checks: [{ code: 'PREFLIGHT_CONFIG_INVALID', severity: 'blocking' }],
    });
  });

  it('checks the actual spec heading and returns the same owner-needed failure from MCP', async () => {
    const repo = repository({
      '.postbox/crew.yaml':
        'gate:\n  requireSpecSections: [Functional Requirements, Success Criteria]\n',
      'specs/099-demo/spec.md':
        'Functional Requirements\n=======================\n\nBehavior.\n\n~~~md\n# Success Criteria\n~~~\n',
    });
    const h = await harness(repo);
    const input = { repoPath: repo, brief: 'Implement 099' };
    const http = await h.request(input);
    expect(http.statusCode).toBe(200);
    expect(http.json()).toMatchObject({
      ready: false,
      ownerNeeded: true,
      attentionTier: 'needs_owner',
      checks: expect.arrayContaining([
        {
          code: 'GATE_MISSING_SECTIONS',
          section: 'Success Criteria',
          severity: 'blocking',
          message: expect.any(String),
        },
      ]),
    });
    expect(await callTool(h.client, 'crew_preflight', input)).toEqual(http.json());
    write(
      repo,
      'specs/099-demo/spec.md',
      '## Functional Requirements\n\nBehavior.\n\n## Success Criteria *(mandatory)*\n\nObservable result.\n',
    );
    expect((await h.request(input)).json()).toMatchObject({ ready: true, ownerNeeded: false });
  });

  it('applies configured spec headings to inline briefs and issues without a spec reference', async () => {
    const repo = repository({
      '.postbox/crew.yaml': 'gate:\n  requireSpecSections: [Deliverables]\n',
    });
    const h = await harness(repo);
    const input = { repoPath: repo, brief: 'Implement this change' };
    const report = (await h.request(input)).json();
    expect(report).toMatchObject({
      ready: false,
      ownerNeeded: true,
      checks: expect.arrayContaining([
        {
          code: 'GATE_MISSING_SECTIONS',
          section: 'Deliverables',
          severity: 'blocking',
          message: expect.any(String),
        },
      ]),
    });
    expect(await callTool(h.client, 'crew_preflight', input)).toEqual(report);
    expect(
      (
        await h.request({ repoPath: repo, issueBody: '## Deliverables\n\nA working preview.' })
      ).json(),
    ).toMatchObject({ ready: true, ownerNeeded: false });
  });

  it('blocks an unresolved BB launch project and accepts an explicit or launcher fallback project', async () => {
    vi.stubEnv('POSTBOX_BB_PROJECT', undefined);
    const repo = repository();
    const h = await harness(repo, {}, new FakeProjectResolver());
    const input = { repoPath: repo };
    const report = (await h.request(input)).json();
    expect(report).toMatchObject({
      ready: false,
      ownerNeeded: false,
      resolvedConfig: { bbProject: null },
      checks: [{ code: 'PREFLIGHT_PROJECT_UNRESOLVED', severity: 'blocking' }],
    });
    expect(await callTool(h.client, 'crew_preflight', input)).toEqual(report);
    vi.stubEnv('POSTBOX_BB_PROJECT', 'configured-project');
    expect((await h.request(input)).json()).toMatchObject({
      ready: true,
      resolvedConfig: { bbProject: 'configured-project' },
      checks: [],
    });
    expect(
      await callTool(h.client, 'postbox_crew_preflight', {
        ...input,
        bbProject: 'explicit-project',
      }),
    ).toMatchObject({ ready: true, resolvedConfig: { bbProject: 'explicit-project' } });
  });

  it('bounds a never-settling project lookup on HTTP and MCP', async () => {
    vi.stubEnv('POSTBOX_BB_PROJECT', undefined);
    const repo = repository();
    const h = await harness(repo, {}, { resolve: () => new Promise<string | undefined>(() => {}) });
    const input = { repoPath: repo };
    const report = (await h.request(input)).json();
    expect(report).toMatchObject({
      ready: false,
      ownerNeeded: false,
      resolvedConfig: { bbProject: null },
      checks: [{ code: 'PREFLIGHT_PROJECT_LOOKUP_TIMEOUT', severity: 'blocking' }],
    });
    expect(await callTool(h.client, 'crew_preflight', input)).toEqual(report);
    vi.stubEnv('POSTBOX_BB_PROJECT', 'configured-project');
    expect((await h.request(input)).json()).toMatchObject({
      ready: true,
      resolvedConfig: { bbProject: 'configured-project' },
      checks: [{ code: 'PREFLIGHT_PROJECT_LOOKUP_TIMEOUT', severity: 'warning' }],
    });
  });

  it('checks dirtiness and worktree refs and keeps mechanical failures in triage', async () => {
    const repo = repository({
      '.postbox/crew.yaml': 'gate:\n  requireCleanSharedCheckout: true\n',
    });
    const h = await harness(repo);
    write(repo, 'untracked.ts', 'export const fixture = 1;\n');
    expect((await h.request({ repoPath: repo })).json()).toMatchObject({
      ready: false,
      ownerNeeded: false,
      checks: [{ code: 'PREFLIGHT_DIRTY_CHECKOUT', severity: 'blocking' }],
    });
    expect((await h.request({ repoPath: repo, isolation: 'worktree' })).json()).toMatchObject({
      ready: true,
      resolvedConfig: {
        isolation: 'worktree',
        clean: null,
        baseBranch: 'main',
        baseSha: git(repo, 'rev-parse', 'HEAD'),
      },
    });
    expect(
      (
        await h.request({ repoPath: repo, isolation: 'worktree', baseBranch: 'missing-branch' })
      ).json(),
    ).toMatchObject({
      ready: false,
      ownerNeeded: false,
      checks: [{ code: 'PREFLIGHT_BASE_BRANCH_NOT_FOUND', severity: 'blocking' }],
    });
  });

  it('blocks tracked edits inside a submodule without refreshing either Git index', async () => {
    const origin = repository();
    const repo = repository({
      '.postbox/crew.yaml': 'gate:\n  requireCleanSharedCheckout: true\n',
    });
    git(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      '--name',
      'sample',
      origin,
      'deps/sample',
    );
    commitFixture(repo, 'add fixture submodule');
    const h = await harness(repo);
    const input = { repoPath: repo };
    const indexes = ['.git/index', '.git/modules/sample/index'];
    const before = indexes.map((index) => readFileSync(join(repo, index)));
    expect((await h.request(input)).json()).toMatchObject({
      ready: true,
      resolvedConfig: { clean: true },
    });
    write(repo, 'deps/sample/README.md', '# Edited\n');
    const report = (await h.request(input)).json();
    expect(report).toMatchObject({
      ready: false,
      ownerNeeded: false,
      resolvedConfig: { clean: false },
      checks: [{ code: 'PREFLIGHT_DIRTY_CHECKOUT', severity: 'blocking' }],
    });
    expect(await callTool(h.client, 'crew_preflight', input)).toEqual(report);
    expect(indexes.map((index) => readFileSync(join(repo, index)))).toEqual(before);
  });

  it('blocks over-budget charters with a section diagnosis and rejects symlinked specs', async () => {
    const repo = repository({
      '.postbox/crew.yaml': 'gate:\n  requireSpecSections: [Problem]\n',
      '.postbox/charter/90-extra.md': `<!-- section: extra -->\n${'é'.repeat(17_000)}\n`,
    });
    const h = await harness(repo);
    const oversized = (
      await h.request({ repoPath: repo, brief: '## Problem\n\nA specific issue.' })
    ).json<PreflightReport>();
    expect(oversized).toMatchObject({
      ready: false,
      ownerNeeded: false,
      charterSha256: null,
      checks: expect.arrayContaining([
        {
          code: 'CHARTER_OVER_BUDGET',
          severity: 'blocking',
          section: null,
          message: expect.stringMatching(/extra \(340[0-9]+ bytes\)/),
        },
      ]),
    });
    const outside = repository({ 'spec.md': '## Problem\n\nExternal.\n' });
    mkdirSync(join(repo, 'specs/099-demo'), { recursive: true });
    symlinkSync(join(outside, 'spec.md'), join(repo, 'specs/099-demo/spec.md'));
    expect((await h.request({ repoPath: repo, specKey: '099-demo' })).json()).toMatchObject({
      checks: expect.arrayContaining([
        expect.objectContaining({ code: 'PREFLIGHT_SPEC_UNREADABLE', severity: 'blocking' }),
      ]),
    });
  });

  it('reports same-tenant overlap with a live crew only', async () => {
    const repo = repository();
    const h = await harness(repo);
    for (const [id, tenantId, state] of [
      ['live', 'default', 'executing'],
      ['foreign', 'other-tenant', 'executing'],
      ['done', 'default', 'done'],
    ] as const) {
      h.store.insertCrewRun({
        id,
        tenantId,
        state,
        brief: 'Sibling crew',
        territory: ['src/feature'],
        workingContext: { repoPath: repo, isolation: 'shared' },
        config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
        summary: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    const before = h.changes();
    const report = (
      await h.request({ repoPath: repo, territory: ['src/feature/module.ts'] })
    ).json();
    expect(report).toMatchObject({
      ready: true,
      territoryOverlaps: [
        { runId: 'live', overlaps: [{ left: 'src/feature/module.ts', right: 'src/feature' }] },
      ],
    });
    expect(h.changes()).toBe(before);
  });
});

describe('structural checks and attention classification (038)', () => {
  it('recognizes multiline Setext headings and respects paragraph boundaries', async () => {
    const { missingSpecSections } = await import('../src/domain/preflight');
    expect(
      missingSpecSections('Functional\nRequirements\n------------\n\nBody.', [
        'Functional Requirements',
      ]),
    ).toEqual([]);
    expect(missingSpecSections('Unrelated\nProblem\n------------\n\nBody.', ['Problem'])).toEqual([
      'Problem',
    ]);
  });

  it('handles Markdown headings and ignores fenced headings and placeholder comments', async () => {
    const { validateIssueSections } = await import('../src/domain/preflight');
    const prose = [
      'Problem',
      '=======',
      'A concrete issue.',
      '```sh',
      '# Out of Scope',
      '```',
      '### Acceptance Criteria ###',
      '- [ ] A result is visible.',
      '## Out of Scope',
      '<!-- Fill this in. -->',
      '',
    ].join('\n');
    expect(validateIssueSections(prose, true)).toMatchObject([
      { code: 'ISSUE_MISSING_SECTION', section: 'Out of Scope', severity: 'blocking' },
    ]);
    expect(validateIssueSections(prose, false)).toMatchObject([
      { code: 'ISSUE_MISSING_SECTION', section: 'Out of Scope', severity: 'warning' },
    ]);
  });

  it('distinguishes owner decisions from mechanical reasons', async () => {
    const { classifyAttention } = await import('../src/domain/preflight');
    for (const reason of [
      'pending_ask',
      'class_c',
      'needs_decision',
      'owner_decision',
      'escalate',
      'GATE_MISSING_SECTIONS',
    ]) {
      expect(classifyAttention(reason)).toEqual({
        ownerNeeded: true,
        attentionTier: 'needs_owner',
        reasonCode: reason,
      });
    }
    for (const reason of [
      'review_cap_exhausted',
      'execution_failure',
      'launch_exhausted',
      'PREFLIGHT_DIRTY_CHECKOUT',
    ]) {
      expect(classifyAttention(reason)).toEqual({
        ownerNeeded: false,
        attentionTier: 'needs_triage',
        reasonCode: reason,
      });
    }
  });
});
