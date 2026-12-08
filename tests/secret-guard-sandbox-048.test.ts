import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitGuardError, runGit, verifyWorkerTree } from '../src/adapters/git-guards';
import type { GitHubClient } from '../src/adapters/github';
import {
  probeSandboxRuntime,
  scrubRunnerEnv,
  wrapSandboxedCommand,
} from '../src/adapters/runner-sandbox';
import type { RunnerConfiguration } from '../src/adapters/shared-runner';
import { WorktreeSlotPool } from '../src/adapters/worktree-slots';
import {
  parseSharedRunnerArgs,
  runSharedRunner,
  serializeSharedRunnerEvent,
} from '../src/cli/shared-runner';
import { FakeClock } from '../src/domain/clock';
import { formatRedFlagsForReview, scanDiffForRedFlags } from '../src/domain/red-flags';
import { redactSecrets, scanTextForSecrets } from '../src/domain/secret-guard';
import type {
  GitHubQuestionThread,
  QaVerificationReport,
  SharedGitHubExtendedApi,
} from '../src/domain/shared';
import type { ReviewFinding, TaskDecisionRecord } from '../src/domain/wave1-types';
import { logger } from '../src/obs/logger';
import {
  createGitHubQuestionIntent,
  escapeMarkdown,
  parseQuestionMarker,
  SharedGitHubProjector,
} from '../src/services/shared-github';
import { deliverVerifiedPullRequest } from '../src/services/shared-qa-pr';
import { MemoryStore } from '../src/store/memory';
import { tenant } from './helpers/shared-026';
import { githubHarness } from './helpers/shared-026.github';

const sample = 'Z8cy3Bd44wU20A4cp0Qb79M2SS6yz7H9N';
const githubToken = 'gh' + 'p_' + sample;
const anthropicKey = 'sk' + '-ant-api03-' + sample;
const runtimeValue = 'fixture@runtime-secret/v1!';
const literalSecrets = [runtimeValue];
const pemStart = '-----BEGIN ' + 'PRIVATE KEY-----';
const pemEnd = '-----END ' + 'PRIVATE KEY-----';
const jwt = 'eyJhbGciOiJIUzI1NiJ9.' + sample + '.' + sample;
const headSha = '1cf5efb9f1d6631f98f96d30abcac2d23154d076';
const marker = (rule: string) => '[REDACTED:' + rule + ']';

function expectNoRawSecrets(value: unknown, secrets: readonly string[]) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) expect(serialized.includes(secret)).toBe(false);
}

const directories: string[] = [];
async function fixtureDirectory() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-048-')));
  directories.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('048 SecretGuard', () => {
  it.each([
    ['github_token', githubToken],
    ['github_token', 'gh' + 's_' + sample],
    ['github_token', 'github' + '_pat_' + sample],
    ['anthropic_key', anthropicKey],
    ['openai_key', 'sk' + '-proj-' + sample],
    ['openai_key', 'sk' + '-' + sample],
    ['aws_access_key', 'AK' + 'IA' + sample.slice(0, 16).toUpperCase()],
    ['aws_access_key', 'AS' + 'IA' + sample.slice(0, 16).toUpperCase()],
    ['gcp_api_key', 'AI' + 'za' + (sample + '9xvsK7').slice(0, 35)],
    ['slack_token', 'xox' + 'b-1310-' + sample],
    ['stripe_key', 'sk' + '_live_' + sample],
    ['stripe_key', 'rk' + '_live_' + sample],
    ['private_key_pem', [pemStart, sample, pemEnd].join('\n')],
    ['private_key_pem', pemStart + '\\n' + sample],
    ['literal_secret', runtimeValue],
  ])('locates and redacts %s', (rule, value) => {
    const text = 'prologue\r\n  ' + value;
    const options = { literalSecrets };
    const result = redactSecrets(text, options);
    expect(result).toMatchObject({
      redactedText: 'prologue\r\n  ' + marker(rule),
      redactedCount: 1,
      rulesTriggered: [rule],
      detections: [{ ruleId: rule, line: 2, column: 3 }],
    });
    expect(scanTextForSecrets(text, options)).toEqual(result.detections);
    expectNoRawSecrets(result, [value]);
  });

  it('redacts a Basic Auth password under an example username and a bearer JWT', () => {
    const userInfo = 'example-user:' + sample;
    const text = 'https://' + userInfo + '@internal.test\nAuthorization: Bearer ' + jwt;
    const result = redactSecrets(text);
    expect(result.redactedText).toBe(
      'https://' +
        marker('url_basic_auth') +
        '@internal.test\nAuthorization: Bearer ' +
        marker('jwt_bearer'),
    );
    expectNoRawSecrets(result, [userInfo, jwt, sample]);
  });

  it.each(["'", '"', String.fromCharCode(96)])(
    'redacts static assignments delimited by %s',
    (quote) => {
      const prefix = 'const options={password:' + quote;
      const result = redactSecrets(prefix + sample + quote + '};');
      expect(result.redactedText).toBe(
        prefix + marker('high_entropy_secret_assignment') + quote + '};',
      );
      expect(result.detections).toEqual([
        {
          ruleId: 'high_entropy_secret_assignment',
          line: 1,
          column: prefix.length + 1,
          maskedPreview: '[REDACTED]',
        },
      ]);
      expectNoRawSecrets(result, [sample]);
    },
  );

  it('detects unquoted configuration literals and ignores placeholders, IDs, and source references', () => {
    const backtick = String.fromCharCode(96);
    const benign = [
      'API_KEY=YOUR_API_KEY',
      'API_KEY=EXAMPLE',
      'API_KEY=1234-5678-ABCD',
      'API_KEY=000000',
      'API_KEY=' + '$' + '{MY_SECRET}',
      'API_KEY=61fd47b3-382f-4de5-b136-5c087ebdd09f',
      'API_KEY=' + headSha,
      'API_KEY=a665c8fe7728112053c1a3164f5c69dac85fa60c3f8198d09584fe2bfb0c1bcc',
      'gh' + 'p_' + 'X'.repeat(36),
      'AK' + 'IAIOSFODNN7EXAMPLE',
      'const token = legacy.LeaseRenewInput.properties.token;',
      "const password = credentials.slice(credentials.indexOf(':') + 1);",
      'const password=' + backtick + '$' + '{process.env.SERVICE_PASSWORD}' + backtick,
    ].join('\n');
    expect(redactSecrets(benign)).toEqual({
      redactedText: benign,
      redactedCount: 0,
      rulesTriggered: [],
      detections: [],
    });
    expect(redactSecrets('API_KEY=' + sample).redactedText).toBe(
      'API_KEY=' + marker('high_entropy_secret_assignment'),
    );
  });

  it('masks overlapping registered literals completely', () => {
    const result = redactSecrets('prefix ababa suffix', {
      literalSecrets: ['', 'aba', 'bab', 'aba'],
    });
    expect(result.redactedText).toBe('prefix ' + marker('literal_secret') + ' suffix');
    expect(result.redactedCount).toBe(1);
  });
});

const git = async (path: string, ...args: string[]) => (await runGit(path, args)).stdout.trim();

async function commit(path: string, file: string, body: string, message: string) {
  await writeFile(join(path, file), body);
  await git(path, 'add', '--', file);
  await git(path, 'commit', '-m', message);
  return git(path, 'rev-parse', 'HEAD');
}

async function worktreeFixture(options: { literalSecrets?: string[] } = {}) {
  const root = await fixtureDirectory();
  const remote = join(root, 'remote');
  await mkdir(remote);
  await git(remote, 'init', '-b', 'main');
  const baseSha = await commit(remote, 'tracked.txt', 'baseline\n', 'Initial commit');
  const run = { tenantId: 'tenant', runId: 'run-048' };
  const pool = new WorktreeSlotPool({ postboxHome: join(root, 'postbox'), ...options });
  const state = await pool.prepareRun({
    ...run,
    repoScope: 'org/project',
    remoteUrl: remote,
    baseBranch: 'main',
  });
  return { baseSha, pool, state, assignment: (taskId: string) => ({ ...run, taskId, attempt: 0 }) };
}

async function expectVeto(action: Promise<unknown>, location: string, rule: string, raw: string) {
  const error: unknown = await action.catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(GitGuardError);
  if (!(error instanceof GitGuardError)) throw new Error('Expected the Git guard to veto');
  expect(error.code).toBe('SECRET_LEAK_DETECTED');
  expect(error.message).toContain(location);
  expect(error.message).toContain(rule);
  expect(error.message.includes(raw)).toBe(false);
}

describe('048 diff and worktree veto', () => {
  it('masks every advisory on a confirmed line and retains heuristic-only warnings', () => {
    const diff = [
      '--- a/src/config.ts',
      '+++ b/src/config.ts',
      '@@ -0,0 +7,2 @@',
      '+// eslint-disable-next-line ' + githubToken,
      '+const mock = "' + 'gh' + 'p_' + 'X'.repeat(36) + '";',
      '',
    ].join('\n');
    const flags = scanDiffForRedFlags(diff);
    expect(flags).toMatchObject([
      { code: 'TYPE_OR_LINT_SUPPRESSION', line: 7, snippet: marker('github_token') },
      { code: 'SECRET_LEAK_DETECTED', line: 7, snippet: marker('github_token') },
      { code: 'SUSPECTED_SECRET_LITERAL', line: 8, snippet: '[credential redacted]' },
    ]);
    const review = formatRedFlagsForReview(flags, 'json');
    expect(review).toContain(marker('github_token'));
    expectNoRawSecrets([flags, review], [githubToken]);
  });

  it('vetoes a tracked secret removed later in history and a private key in a commit message', async () => {
    const { pool, baseSha, assignment } = await worktreeFixture();
    const worker = await pool.claimWork(assignment('history'));
    await commit(worker.path, 'tracked.txt', githubToken + '\n', 'First change');
    await commit(worker.path, 'tracked.txt', 'baseline\n', 'Restore the initial file');
    await expectVeto(
      verifyWorkerTree(worker.path, { baseSha }),
      'tracked.txt:1',
      'github_token',
      githubToken,
    );
    const observe = vi.fn();
    await expectVeto(
      pool.completeWork(worker, observe),
      'tracked.txt:1',
      'github_token',
      githubToken,
    );
    expect(observe).not.toHaveBeenCalled();
    await pool.release(worker);
    const next = await pool.claimWork(assignment('message'));
    const sha = await commit(
      next.path,
      'safe.txt',
      'benign\n',
      'Change\n\n' + pemStart + '\n' + sample + '\n' + pemEnd,
    );
    await expectVeto(pool.completeWork(next), sha + ':3', 'private_key_pem', sample);
    await pool.release(next);
  }, 30_000);

  it('checks registered literals after sanitization and before either publication path', async () => {
    const normalized = 'Refs #26';
    const { pool, baseSha, state, assignment } = await worktreeFixture({
      literalSecrets: [normalized, runtimeValue],
    });
    const worker = await pool.claimWork(assignment('sanitize'));
    await commit(worker.path, 'safe.txt', 'benign\n', 'Closes #26');
    await expectVeto(pool.completeWork(worker), 'commit message', 'literal_secret', normalized);
    await pool.release(worker);

    const candidate = await pool.claimWork(assignment('candidate'));
    const dirtySha = await commit(candidate.path, 'tracked.txt', runtimeValue + '\n', 'Change');
    await expectVeto(pool.completeWork(candidate), 'tracked.txt:1', 'literal_secret', runtimeValue);
    const reviewedSha = await commit(candidate.path, 'tracked.txt', 'baseline\n', 'Restore base');
    await pool.release(candidate);
    const review = await pool.claimReview({
      ...assignment('imported-review'),
      baseSha: dirtySha,
      reviewedSha,
    });
    await expectVeto(
      pool.completeReview(review, 'SHIP'),
      'tracked.txt:1',
      'literal_secret',
      runtimeValue,
    );
    const authorize = vi.fn(async () => undefined);
    await expectVeto(
      pool.completeReview(review, 'SHIP', authorize),
      'tracked.txt:1',
      'literal_secret',
      runtimeValue,
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(await git(review.repositoryPath, 'rev-parse', state.integrationBranch)).toBe(baseSha);
    await pool.release(review);
  }, 30_000);

  it('scans past 8 MiB and retains multiline runtime literals across batches', async () => {
    const multiline = 'fixture-left!\nfixture-right!';
    const { pool, assignment } = await worktreeFixture({ literalSecrets: [multiline] });
    const count = 9_600;
    const large = ('ordinary text ' + 'x'.repeat(920) + '\n').repeat(count);
    const clean = await pool.claimWork(assignment('large-clean'));
    const sha = await commit(clean.path, 'large.txt', large, 'Large generated fixture');
    await expect(pool.completeWork(clean)).resolves.toMatchObject({ reviewedSha: sha });
    const late = await pool.claimWork(assignment('large-late'));
    await commit(late.path, 'large.txt', large + githubToken + '\n', 'Late leak');
    await expectVeto(
      pool.completeWork(late),
      'large.txt:' + (count + 1),
      'github_token',
      githubToken,
    );
    await pool.release(late);
    const overlap = await pool.claimWork(assignment('overlap'));
    await commit(overlap.path, 'overlap.txt', 'x'.repeat(64 * 1024) + multiline + '\n', 'Overlap');
    await expectVeto(pool.completeWork(overlap), 'overlap.txt:1', 'literal_secret', multiline);
    await pool.release(overlap);
  }, 30_000);
});

describe('048 outbound payload redaction', () => {
  it('sends redacted question and dashboard comments with audit metadata and intact markers', async () => {
    const h = await githubHarness();
    const audit = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await h.bootstrap();
      const admission = await h.admit();
      expect(admission.status).toBe(200);
      const runId = String(admission.body.runId);
      const metadata = h.store.getSharedRun(tenant, runId)!;
      const question: GitHubQuestionThread = {
        questionId: 'scope-question-048',
        runId,
        githubIssueNumber: metadata.projection!.parentIssueNumber,
        question: 'Clarify the error around ' + anthropicKey + ' and ' + runtimeValue,
        reasonCategory: 'user_behavior_scope',
        impactedBoundary: 'Retry behavior',
        askedAt: h.clock.now().toISOString(),
        status: 'open',
      };
      const options = { literalSecrets };
      const intent = createGitHubQuestionIntent(question, 1, options);
      expectNoRawSecrets(intent, [anthropicKey, runtimeValue]);
      metadata.questions = [question];
      metadata.projection!.intents.push(intent);
      h.store.putSharedRun(metadata);
      const github = h.services.config.shared!.github!;
      await new SharedGitHubProjector(h.store, h.clock, github, tenant, options).reconcile(
        runId,
        () => undefined,
        () => 'Status ' + escapeMarkdown(githubToken + ' ' + runtimeValue),
      );
      const comments = h.comments.map((comment) => String(comment.body));
      const outboundQuestion = comments.find(
        (body) => parseQuestionMarker(body) === question.questionId,
      );
      const dashboard = comments.find((body) =>
        body.startsWith('<!-- postbox:' + tenant + ':' + runId + ':dashboard -->'),
      );
      expect(outboundQuestion).toContain(
        marker('anthropic_key') + ' and ' + marker('literal_secret'),
      );
      expect(dashboard).toContain(marker('github_token') + ' ' + marker('literal_secret'));
      expect(audit).toHaveBeenCalledWith(
        {
          event: 'github_secret_redaction',
          redactedCount: 2,
          rulesTriggered: ['anthropic_key', 'literal_secret'],
        },
        expect.any(String),
      );
      expectNoRawSecrets([comments, audit.mock.calls], [anthropicKey, githubToken, runtimeValue]);
    } finally {
      await h.close();
    }
  }, 30_000);

  it('redacts the transport payloads for PRs, QA and decisions, and follow-up issues', async () => {
    const audit = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const runId = 'delivery-048';
    const scope = {
      scopeId: 'scope',
      owner: 'owner',
      repository: 'repo',
      repositoryId: '20',
      installationId: '10',
    };
    const store = new MemoryStore();
    store.putSharedRun({
      tenantId: tenant,
      runId,
      scopeId: scope.scopeId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'complete',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
    });
    const github = {
      listIssues: vi.fn<GitHubClient['listIssues']>(async () => []),
      createIssue: vi.fn<GitHubClient['createIssue']>(async (_scope, title, body, authorize) => {
        authorize?.();
        return {
          id: '32',
          number: 32,
          title,
          body,
          labels: [],
          state: 'open',
          pullRequest: false,
          appCreator: true,
        };
      }),
      listPullRequests: vi.fn<NonNullable<SharedGitHubExtendedApi['listPullRequests']>>(
        async () => [],
      ),
      upsertPullRequest: vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
        async (_scope, { headBranch, headSha, baseBranch }, authorize) => {
          authorize?.();
          return {
            number: 33,
            url: 'https://github.com/owner/repo/pull/33',
            headBranch,
            headSha,
            baseBranch,
          };
        },
      ),
    };
    const qaReport: QaVerificationReport = {
      runId,
      attempt: 0,
      reviewedIntegrationSha: headSha,
      verdict: 'QA_PASS',
      criteriaChecks: [{ criterion: 'No disclosure', passed: true, evidence: 'Bearer ' + jwt }],
      commandEvidence: [{ command: 'check', exitCode: 0, evidence: 'Diagnostic ' + anthropicKey }],
      findings: [],
    };
    const decision: TaskDecisionRecord = {
      id: 'decision-1',
      tenantId: tenant,
      crewRunId: runId,
      taskId: 'task-1',
      decisionClass: 'B',
      question: 'How to report an issue?',
      choice: 'Preserve the marker',
      rationale: 'Example value ' + runtimeValue,
      alternativesRejected: ['Copy ' + githubToken],
      decidedBy: 'worker',
      createdAt: new FakeClock().now().toISOString(),
    };
    const finding: ReviewFinding = {
      id: 'follow-up',
      severity: 'P2',
      filePath: 'evidence.txt',
      line: 5,
      inDiff: false,
      title: 'Replace ' + githubToken,
      detail: 'The diagnostic contains ' + runtimeValue,
      disposition: 'deferred',
    };
    await deliverVerifiedPullRequest(github, {
      scope,
      tenantId: tenant,
      store,
      runId,
      parentIssueNumber: 30,
      title: 'Deliver ' + githubToken,
      summary: 'Safe summary for ' + runtimeValue,
      baseBranch: 'main',
      headSha,
      qaReport,
      decisions: [decision],
      findings: [finding],
      clock: new FakeClock(),
      authorize: () => undefined,
      literalSecrets,
    });
    const [, pr] = github.upsertPullRequest.mock.calls[0]!;
    const [, issueTitle, issueBody] = github.createIssue.mock.calls[0]!;
    expect(pr.title).toBe('Deliver ' + marker('github_token'));
    expect(pr.body).toContain('## Decisions & Assumptions');
    expect(pr.body).toContain('Example value ' + marker('literal_secret'));
    expect(pr.body).toContain('Bearer ' + marker('jwt_bearer'));
    expect(pr.body).toContain(marker('anthropic_key'));
    expect(pr.body).toContain('Closes #30');
    expect(issueTitle).toBe('Replace ' + marker('github_token'));
    expect(issueBody).toContain('<!-- postbox-followup:delivery-048:follow-up -->');
    expect(issueBody).toContain('The diagnostic contains ' + marker('literal_secret'));
    expect(audit).toHaveBeenCalledWith(
      { event: 'github_secret_redaction', redactedCount: 1, rulesTriggered: ['literal_secret'] },
      expect.any(String),
    );
    expectNoRawSecrets(
      [pr, issueTitle, issueBody, audit.mock.calls],
      [githubToken, jwt, runtimeValue, anthropicKey],
    );
  });

  it('serializes nested runner stderr events with redacted text and valid JSON', () => {
    const event = {
      event: 'provider_exit',
      exitCode: 1,
      paths: ['\n"debug-' + githubToken + '"\n', 'unchanged.txt'],
      result: { evidence: pemStart + '\n' + sample + '\n' + pemEnd },
    };
    const serialized = serializeSharedRunnerEvent(event);
    expect(serialized.split('\n')).toHaveLength(2);
    expect(JSON.parse(serialized)).toEqual({
      ...event,
      paths: ['\n"debug-' + marker('github_token') + '"\n', 'unchanged.txt'],
      result: { evidence: marker('private_key_pem') },
    });
    expectNoRawSecrets(serialized, [githubToken, sample]);
  });
});

describe('048 runner sandbox and CLI', () => {
  it('passes system variables, only the active provider keys, and explicit overrides', () => {
    const host = {
      PATH: '/usr/bin',
      HOME: '/home/fixture',
      AWS_SECRET_ACCESS_KEY: sample,
      DATABASE_URL: 'database',
      GITHUB_TOKEN: githubToken,
      GH_TOKEN: githubToken,
      GCP_SERVICE_ACCOUNT: 'account',
      AZURE_CLIENT_SECRET: sample,
      NPM_TOKEN: sample,
      POSTBOX_ADMIN_TOKEN: runtimeValue,
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      ANTHROPIC_API_KEY: anthropicKey,
      OPENAI_API_KEY: 'sk' + '-' + sample,
      CUSTOM_SETTING: 'explicit',
    };
    expect(scrubRunnerEnv(host)).toEqual({ PATH: host.PATH, HOME: host.HOME });
    expect(scrubRunnerEnv(host, { provider: 'claude-code', allowEnv: ['CUSTOM_SETTING'] })).toEqual(
      {
        PATH: host.PATH,
        HOME: host.HOME,
        ANTHROPIC_API_KEY: host.ANTHROPIC_API_KEY,
        CUSTOM_SETTING: host.CUSTOM_SETTING,
      },
    );
  });

  it('constructs shell-free none, bwrap and Docker commands and isolates home and network', async () => {
    const root = await fixtureDirectory();
    const worktreePath = join(root, 'workspace');
    await mkdir(worktreePath);
    const args = ['subcommand', 'literal $(echo word); value', join(worktreePath, 'file.txt')];
    const spec = {
      executable: '/usr/bin/node',
      args,
      worktreePath,
      slotRoot: root,
      env: { HOME: root, GH_TOKEN: githubToken },
    };
    expect(await wrapSandboxedCommand(spec, { mode: 'none' })).toEqual({
      executable: spec.executable,
      args,
      cwd: worktreePath,
      env: { HOME: root },
      shell: false,
    });
    const bwrap = await wrapSandboxedCommand(spec, { mode: 'bwrap' });
    expect(bwrap).toMatchObject({
      executable: 'bwrap',
      cwd: worktreePath,
      shell: false,
      env: { TMPDIR: '/tmp' },
    });
    expect(bwrap.env.HOME).not.toBe(root);
    expect(bwrap.args).toEqual(
      expect.arrayContaining(['--unshare-all', '--unshare-net', '--ro-bind', '--tmpfs']),
    );
    expect(
      bwrap.args.slice(bwrap.args.indexOf('--bind'), bwrap.args.indexOf('--bind') + 3),
    ).toEqual(['--bind', worktreePath, worktreePath]);
    expect(bwrap.args.slice(-(args.length + 2))).toEqual(['--', spec.executable, ...args]);
    const online = await wrapSandboxedCommand(spec, { mode: 'bwrap', restrictNetwork: false });
    expect(online.args).toContain('--share-net');
    const docker = await wrapSandboxedCommand(spec, {
      mode: 'docker',
      pidsLimit: 80,
      memoryLimitMb: 512,
    });
    expect(docker).toMatchObject({
      executable: 'docker',
      cwd: worktreePath,
      shell: false,
      env: { TMPDIR: '/tmp' },
    });
    expect(docker.env.HOME).not.toBe(root);
    expect(docker.args).toEqual(
      expect.arrayContaining([
        '--rm',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--read-only',
        '--network',
        'none',
        '--pids-limit',
        '80',
        '--memory',
        '512m',
        worktreePath + ':' + worktreePath,
      ]),
    );
    expect(docker.args.slice(-args.length)).toEqual(args);
    expectNoRawSecrets([bwrap, docker], [githubToken]);
  });

  it.each(['bwrap', 'docker'] as const)(
    'rejects symlinks, slot escapes, and unenforced egress in %s',
    async (mode) => {
      const root = await fixtureDirectory();
      const slotRoot = join(root, 'slot');
      const outside = join(root, 'outside');
      await mkdir(slotRoot);
      await mkdir(outside);
      const symlinkPath = join(slotRoot, 'link');
      await symlink(outside, symlinkPath, 'dir');
      const command = { executable: '/usr/bin/node', args: [], slotRoot };
      await expect(
        wrapSandboxedCommand({ ...command, worktreePath: symlinkPath }, { mode }),
      ).rejects.toThrow('without symlinks');
      await expect(
        wrapSandboxedCommand({ ...command, worktreePath: outside }, { mode }),
      ).rejects.toThrow('outside its permitted slot');
      await expect(
        wrapSandboxedCommand(
          { ...command, worktreePath: slotRoot },
          {
            mode,
            egressAllow: ['packages.example.test'],
          },
        ),
      ).rejects.toThrow('require an enforced egress filter');
    },
  );

  it.runIf(process.platform === 'linux')(
    'probes available bwrap and rootless Docker without using the host installations',
    async () => {
      const root = await fixtureDirectory();
      expect(await probeSandboxRuntime('none')).toBe(true);
      expect(await probeSandboxRuntime('bwrap', { env: { PATH: root } })).toBe(false);
      const bwrap = join(root, 'bwrap');
      const docker = join(root, 'docker');
      await writeFile(bwrap, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      expect(await probeSandboxRuntime('bwrap', { env: { PATH: root } })).toBe(true);
      await writeFile(docker, "#!/bin/sh\nprintf '%s\\n' '[\"name=rootless\"]'\n", { mode: 0o700 });
      expect(await probeSandboxRuntime('docker', { env: { PATH: root } })).toBe(true);
      await writeFile(docker, "#!/bin/sh\nprintf '%s\\n' '[\"name=seccomp\"]'\n");
      expect(await probeSandboxRuntime('docker', { env: { PATH: root } })).toBe(false);
    },
  );

  it('parses backwards-compatible defaults and sandbox flags', () => {
    expect(parseSharedRunnerArgs(['--config', 'runner.json'])).toEqual({
      configPath: 'runner.json',
      coordinatorTransport: 'http',
      sandboxPolicy: { mode: 'none', allowEnv: [], egressAllow: [], restrictNetwork: false },
    });
    expect(
      parseSharedRunnerArgs([
        '--config',
        'runner.json',
        '--sandbox',
        'bwrap',
        '--coordinator-transport',
        'mcp',
        '--allow-env',
        'CUSTOM_KEY, OTHER_KEY,CUSTOM_KEY',
        '--egress-allow',
        'Packages.Example.test,mirror.example.test',
      ]),
    ).toEqual({
      configPath: 'runner.json',
      coordinatorTransport: 'mcp',
      sandboxPolicy: {
        mode: 'bwrap',
        allowEnv: ['CUSTOM_KEY', 'OTHER_KEY'],
        egressAllow: ['packages.example.test', 'mirror.example.test'],
        restrictNetwork: true,
      },
    });
    expect(() =>
      parseSharedRunnerArgs(['--config', 'runner.json', '--sandbox', 'unknown']),
    ).toThrow('Usage:');
    expect(() =>
      parseSharedRunnerArgs(['--config', 'runner.json', '--allow-env', 'NOT-A-KEY']),
    ).toThrow('Usage:');
  });

  it('fails before starting the runner when the requested sandbox is unavailable', async () => {
    const root = await fixtureDirectory();
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    const config: RunnerConfiguration = {
      coordinatorUrl: 'http://127.0.0.1:9',
      credentialFile: join(root, 'unused.credential'),
      scopeId: 'scope',
      hostId: 'host-048',
      agentId: 'agent-048',
      maxConcurrent: 1,
      workspaces: [{ id: 'workspace', repositoryId: '20', root: workspace, isolation: 'isolated' }],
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
      artifactOrigins: [],
    };
    const path = join(root, 'runner.json');
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    vi.stubEnv('PATH', root);
    await expect(runSharedRunner(['--config', path, '--sandbox', 'docker'])).rejects.toThrow(
      'Requested docker sandbox runtime is unavailable',
    );
  });
});
