import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GitHubQuestionThread,
  SharedGitHubComment,
  SharedGitHubExtendedApi,
  SharedGitHubPullRequest,
  SharedGitHubPullRequestInput,
  SharedTacticalDecisionInput,
} from '../src/domain/shared';
import {
  createGitHubQuestionIntent,
  desiredGitHubStageLabel,
  fenceGitHubReplyAsData,
  formatQuestionMarker,
  isAuthorizedQuestionResponder,
  isBotOrPostboxComment,
  parseQuestionMarker,
  renderGitHubQuestionComment,
} from '../src/services/shared-github';
import { PoolInvitesService } from '../src/services/pool-invites';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import {
  envelope,
  grantInput,
  hash,
  mcpResult,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from './helpers/shared-026';
import { coordinationHarness, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness, type GitHubHarness } from './helpers/shared-026.github';

function question(runId = 'run'): GitHubQuestionThread {
  return {
    questionId: 'scope-question-1',
    runId,
    githubIssueNumber: 1,
    question: 'What should readers see when access expires?',
    numberedQuestions: ['Show an empty view?', 'Offer renewal?'],
    reasonCategory: 'user_behavior_scope',
    impactedBoundary: 'Expired access',
    askedAt: '2026-11-27T12:00:00.000Z',
    status: 'open',
  };
}

const reply: SharedGitHubComment = {
  id: '750',
  body: 'Offer renewal.',
  userLogin: 'teammate',
  userType: 'User',
  authorAssociation: 'NONE',
};

describe('GitHub question and reply format', () => {
  it('anchors a strict machine marker above a numbered question', () => {
    const marker = formatQuestionMarker('scope-question-1');
    expect(marker).toBe('<!-- postbox-question:scope-question-1 -->');
    const body = renderGitHubQuestionComment(question());
    expect(body.split('\n')[0]).toBe(marker);
    expect(body).toContain('1. Show an empty view?\n');
    expect(body).toContain('2. Offer renewal');
    expect(parseQuestionMarker(body)).toBe('scope-question-1');
    expect(parseQuestionMarker('Copied question\n' + body)).toBeUndefined();
    expect(parseQuestionMarker(marker + 'suffix')).toBeUndefined();
    expect(() => formatQuestionMarker('q -->\n<!--')).toThrow();
  });

  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('accepts verified %s standing', (standing) => {
    expect(isAuthorizedQuestionResponder({ ...reply, authorAssociation: standing })).toBe(true);
  });

  it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR'])(
    'requires verified additional standing for %s',
    (standing) => {
      const comment = { ...reply, authorAssociation: standing };
      expect(isAuthorizedQuestionResponder(comment)).toBe(false);
      expect(isAuthorizedQuestionResponder(comment, { authorLogin: 'Teammate' })).toBe(true);
      expect(
        isAuthorizedQuestionResponder(comment, { assigneeLogins: ['owner', 'teammate'] }),
      ).toBe(true);
      expect(isAuthorizedQuestionResponder(comment, {}, true)).toBe(true);
    },
  );

  it.each([
    { userType: 'Bot' },
    { userLogin: 'fixture[bot]' },
    { appCreator: true },
    { body: 'A quote with <!-- postbox-question:other -->' },
  ])('ignores automated or machine-marked replies (%j)', (patch) => {
    const comment = { ...reply, ...patch, authorAssociation: 'OWNER' };
    expect(isBotOrPostboxComment(comment)).toBe(true);
    expect(isAuthorizedQuestionResponder(comment, { authorLogin: comment.userLogin }, true)).toBe(
      false,
    );
  });

  it('preserves a reply as data without letting it close the fence or add a machine marker', () => {
    const raw =
      'First line\n```\n<!-- postbox-question:other -->\n<details>external text</details>';
    const fenced = fenceGitHubReplyAsData('owner', '750', raw);
    const match = /^.*\n```json\n([\s\S]+)\n```$/.exec(fenced);
    expect(match).not.toBeNull();
    expect(fenced.match(/```/g)).toHaveLength(2);
    expect(fenced).not.toContain('<!--');
    expect(fenced).not.toContain('<details>');
    expect(JSON.parse(match![1]!)).toEqual({ login: 'owner', commentId: '750', body: raw });
  });

  it('maps the normalized stages with owner attention taking precedence', () => {
    expect(desiredGitHubStageLabel('clarifying', false)).toBe('postbox');
    expect(desiredGitHubStageLabel('queued', false)).toBe('postbox');
    expect(desiredGitHubStageLabel('in_dev', false)).toBe('in-dev');
    expect(desiredGitHubStageLabel('in_review', false)).toBe('in-review');
    expect(desiredGitHubStageLabel('in_qa', false)).toBe('in-qa');
    expect(desiredGitHubStageLabel('delivered', false)).toBe('pr-ready');
    expect(desiredGitHubStageLabel('in_dev', true)).toBe('needs-author');
  });
});

describe.each(['memory', 'sqlite'] as const)('%s GitHub Q&A projection', (kind) => {
  let h: GitHubHarness;
  afterEach(async () => {
    await h?.close();
  });

  async function admitted() {
    h = await githubHarness(kind);
    await h.bootstrap();
    const { status, body } = await h.admit();
    expect(status).toBe(200);
    return String(body.runId);
  }

  const reconcile = (runId: string, requestId: string) =>
    h.request('reconcile', { ...envelope(requestId), runId });

  it('adopts a verified question after a lost create response and retains one dashboard', async () => {
    const runId = await admitted();
    const pending = question(runId);
    const metadata = h.store.getSharedRun(tenant, runId)!;
    metadata.questions = [pending];
    metadata.waitReason = 'waiting_on_github_author';
    metadata.ownerNeeded = true;
    metadata.projection!.intents.push(createGitHubQuestionIntent(pending, 1));
    h.store.putSharedRun(metadata);
    const marker = formatQuestionMarker(pending.questionId);
    h.comments.push({
      id: '499',
      body: renderGitHubQuestionComment(pending),
      user: { login: 'owner', type: 'User' },
    });
    h.faults.loseComment = true;
    const unknown = await reconcile(runId, 'question-lost-response');
    expect(unknown.status).toBe(200);
    expect(unknown.body.uncertain).toBe(1);
    expect(h.store.getSharedRun(tenant, runId)?.questions?.[0]?.questionCommentId).toBeUndefined();

    for (const requestId of ['question-readback', 'question-retry']) {
      const result = await reconcile(runId, requestId);
      expect(result.status).toBe(200);
      expect(result.body.uncertain).toBe(0);
    }
    const questionComments = h.comments.filter((comment) =>
      String(comment.body).startsWith(marker),
    );
    expect(questionComments).toHaveLength(2);
    const persisted = h.store.getSharedRun(tenant, runId)!;
    expect(persisted.questions?.[0]).toMatchObject({
      status: 'open',
      questionCommentId: questionComments[1]!.id,
    });
    expect(persisted.dashboardCommentId).toBeDefined();
    expect(persisted.dashboardCommentId).not.toBe(persisted.questions?.[0]?.questionCommentId);
    expect(h.comments).toHaveLength(3);
  });

  it('updates stage labels idempotently and preserves the admission and user labels', async () => {
    const runId = await admitted();
    h.parent.labels = [{ name: 'bug' }, { name: 'crew' }, { name: 'in-qa' }];
    const metadata = h.store.getSharedRun(tenant, runId)!;
    metadata.stage = 'in_review';
    metadata.waitReason = 'waiting_on_github_author';
    metadata.ownerNeeded = true;
    h.store.putSharedRun(metadata);
    const sync = vi.fn<NonNullable<SharedGitHubExtendedApi['syncIssueLabels']>>(
      async (_scope, _number, { add, remove }, authorize) => {
        authorize();
        h.parent.labels = h.parent.labels.filter(({ name }) => !remove.includes(name));
        h.parent.labels.push(...add.map((name) => ({ name })));
      },
    );
    h.services.config.shared!.github!.syncIssueLabels = sync;
    expect((await reconcile(runId, 'labels-waiting')).status).toBe(200);
    expect((await reconcile(runId, 'labels-waiting-again')).status).toBe(200);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(h.parent.labels.map(({ name }) => name).sort()).toEqual([
      'bug',
      'crew',
      'needs-author',
      'postbox',
    ]);

    const resumed = h.store.getSharedRun(tenant, runId)!;
    resumed.ownerNeeded = false;
    delete resumed.waitReason;
    h.store.putSharedRun(resumed);
    expect((await reconcile(runId, 'labels-resumed')).status).toBe(200);
    expect(h.parent.labels.map(({ name }) => name).sort()).toEqual([
      'bug',
      'crew',
      'in-review',
      'postbox',
    ]);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('preserves label changes made between reading the issue and writing its stage', async () => {
    const runId = await admitted();
    h.parent.labels = [{ name: 'crew' }, { name: 'in-dev' }];
    const metadata = h.store.getSharedRun(tenant, runId)!;
    metadata.stage = 'in_qa';
    h.store.putSharedRun(metadata);

    function teammateChangesLabels() {
      h.parent.labels = h.parent.labels.filter(({ name }) => name !== 'crew');
      h.parent.labels.push({ name: 'priority: high' });
    }

    h.services.config.shared!.github!.syncIssueLabels = async (
      _scope,
      _number,
      change,
      authorize,
    ) => {
      teammateChangesLabels();
      authorize();
      h.parent.labels = h.parent.labels.filter(({ name }) => !change.remove.includes(name));
      h.parent.labels.push(...change.add.map((name) => ({ name })));
    };

    expect((await reconcile(runId, 'concurrent-labels')).status).toBe(200);
    expect(h.parent.labels.map(({ name }) => name).sort()).toEqual([
      'in-qa',
      'postbox',
      'priority: high',
    ]);
  });

  it.each([false, true])(
    'projects one self-contained task under the dashboard (existing issue attached: %s)',
    async (attach) => {
      const runId = await admitted();
      if (attach) {
        h.issues.push({
          ...h.parent,
          id: '77',
          number: 2,
          title: 'Existing task',
        });
      }
      const { input } = await h.planning();
      const [task] = input.tasks.slice(-1);
      const plan = {
        ...input,
        tasks: [{ ...task, dependsOn: [], ...(attach ? { existingIssueId: '77' } : {}) }],
      };
      expect((await h.request('plan', plan, tokens.contributor)).status).toBe(200);
      const result = await reconcile(runId, 'single-task');
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ blocked: 0, pending: 0, uncertain: 0 });
      expect(h.issues).toHaveLength(attach ? 2 : 1);
      expect(h.parents.size).toBe(attach ? 1 : 0);
      expect(h.comments).toHaveLength(1);
      expect(h.parent.labels).toEqual([{ name: 'crew' }]);
    },
  );

  it('retains bounded standing and issue metadata only for authenticated webhook deliveries', async () => {
    await admitted();
    const secret = Buffer.from('fixture-webhook-secret');
    h.services.config.shared!.webhookSecret = secret;
    const payload = {
      installation: { id: 10 },
      repository: { id: 20, full_name: 'owner/repo' },
      issue: {
        id: 30,
        number: 1,
        body: 'Updated acceptance criteria\r\n- Show renewal for expired access. ✓',
        user: { login: 'owner', type: 'User' },
        assignees: [
          { login: 'teammate', type: 'User' },
          { login: 'invalid login', type: 'User' },
        ],
        labels: [{ name: 'crew' }, { name: 'in-review' }, { name: 'bad\u0000label' }],
      },
      sender: { login: 'teammate', type: 'User' },
    };
    const comment = {
      id: 750,
      body: 'Offer\r\nrenewal.\u0000',
      user: { login: 'teammate', type: 'User' },
      author_association: 'COLLABORATOR',
      created_at: '2026-11-27T12:10:00Z',
    };
    const deliver = (id: string, event: string, hint: object, signed = true) => {
      const raw = Buffer.from(JSON.stringify(hint));
      const signature =
        'sha256=' +
        createHmac('sha256', signed ? secret : 'wrong')
          .update(raw)
          .digest('hex');
      return h.services.shared!.webhooks.ingest('integration', id, event, signature, raw);
    };
    expect(() =>
      deliver('forged', 'issue_comment', { ...payload, action: 'created', comment }, false),
    ).toThrow(/signature/);
    expect(h.store.getSharedWebhook(tenant, 'integration', 'forged')).toBeUndefined();
    for (const action of ['created', 'edited']) {
      const event = { ...payload, action, comment };
      expect(deliver(action, 'issue_comment', event).state).toBe('queued');
      expect(deliver(action, 'issue_comment', event).state).toBe('duplicate');
      expect(h.store.getSharedWebhook(tenant, 'integration', action)).toMatchObject({
        issueAuthorLogin: 'owner',
        issueAssigneeLogins: ['teammate'],
        issueLabels: ['crew', 'in-review'],
        comment: {
          id: '750',
          body: 'Offer\nrenewal.',
          userLogin: 'teammate',
          userType: 'User',
          authorAssociation: 'COLLABORATOR',
          appCreator: false,
          createdAt: '2026-11-27T12:10:00.000Z',
        },
      });
      expect(h.store.getSharedWebhook(tenant, 'integration', action)).not.toHaveProperty(
        'issueBodySha256',
      );
    }
    for (const action of ['unlabeled', 'edited']) {
      const id = 'issue-' + action;
      expect(deliver(id, 'issues', { ...payload, action }).state).toBe('queued');
      expect(h.store.getSharedWebhook(tenant, 'integration', id)).toMatchObject({
        issueActor: { userLogin: 'teammate', userType: 'User' },
        issueAuthorLogin: 'owner',
        issueAssigneeLogins: ['teammate'],
        issueLabels: ['crew', 'in-review'],
        issueBodySha256: hash(payload.issue.body),
      });
    }
    for (const [index, body] of [null, 'x'.repeat(65537)].entries()) {
      const id = 'invalid-issue-body-' + index;
      expect(
        deliver(id, 'issues', { ...payload, action: 'edited', issue: { ...payload.issue, body } })
          .state,
      ).toBe('queued');
      expect(h.store.getSharedWebhook(tenant, 'integration', id)).not.toHaveProperty(
        'issueBodySha256',
      );
    }
    expect(
      deliver('foreign-edit', 'issue_comment', {
        ...payload,
        action: 'edited',
        sender: { login: 'outside-contributor', type: 'User' },
        comment,
      }).state,
    ).toBe('queued');
    expect(
      h.store.getSharedWebhook(tenant, 'integration', 'foreign-edit')?.comment,
    ).toBeUndefined();
  });
});

describe.each(['memory', 'sqlite'] as const)('%s shared decision ledger', (kind) => {
  it.each(['webhook', 'polling'] as const)(
    'delivers only the winning tactical decisions and the verified %s answer',
    async (source) => {
      const h = await githubHarness(kind);
      const database = kind === 'sqlite' ? new Database(h.dbPath) : undefined;
      const store = database ? new SqliteStore(h.dbPath, () => database) : h.store;
      try {
        const call = async (
          operation: string,
          input: Record<string, unknown>,
          token = tokens.operator,
        ) => {
          const result = await h.request(operation, input, token);
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          return result.body;
        };
        const config = h.services.config.shared!;
        const github = config.github!;
        config.artifactOrigins = [h.baseUrl];
        const comments: SharedGitHubComment[] = [];
        github.getIssueDetails = async (scope, number) => ({
          ...(await github.getIssue(scope, number)),
          authorLogin: h.parent.user.login,
          assigneeLogins: [],
        });
        github.listIssueCommentsDetailed = async () => comments;
        github.syncIssueLabels = async (_scope, _number, { add, remove }, authorize) => {
          authorize();
          h.parent.labels = h.parent.labels.filter(({ name }) => !remove.includes(name));
          h.parent.labels.push(...add.map((name) => ({ name })));
        };
        await call('scope_put', { ...scopeInput(), qaStage: 'off', baseBranch: 'main' });
        const admitted = await h.admit();
        expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
        const runId = admitted.body.runId as string;
        const { input } = await h.planning();
        const plan = await call('plan', { ...input, tasks: [input.tasks[0]] }, tokens.contributor);
        const taskId = (plan.tasks as Array<{ taskId: string }>)[0]!.taskId;
        const registerDev = (bootId: string) =>
          call(
            'host_register',
            {
              ...registerInput(bootId),
              bootId,
              hostId: 'ledger-dev',
              roles: ['dev'],
              maxConcurrent: 1,
            },
            tokens.contributor,
          );
        let dev = await registerDev('dev-before-answer');
        await call(
          'grant_put',
          {
            ...grantInput('ledger-reviewer'),
            poolId: 'pool-b',
            roles: ['reviewer'],
            workspaces: [{ ...workspace, id: 'workspace-b' }],
          },
          tokens.other,
        );
        const reviewer = await call(
          'host_register',
          {
            ...registerInput('ledger-reviewer'),
            hostId: 'ledger-reviewer',
            roles: ['reviewer'],
            workspaceIds: ['workspace-b'],
          },
          tokens.other,
        );
        const claim = async (kind: 'work' | 'review', index: string, expectedAttempt: number) => {
          const { sessionId, generation } = kind === 'work' ? dev : reviewer;
          const token = kind === 'work' ? tokens.contributor : tokens.other;
          const inbox = await call(
            'inbox',
            {
              contractVersion: '1.0',
              correlationId: 'ledger-inbox',
              scopeId: 'scope',
              sessionId,
              generation,
              role: kind === 'work' ? 'dev' : 'reviewer',
              limit: 10,
              waitMs: 0,
            },
            token,
          );
          const notice = (inbox.deliveries as Array<Record<string, unknown>>).find(
            (item) => item.kind === `${kind}_available`,
          )!;
          expect(notice).toMatchObject({ taskId, attempt: expectedAttempt });
          return call(
            'claim',
            {
              ...envelope(index),
              runId,
              sessionId,
              generation,
              kind,
              processInstanceId: index,
              invitationMessageId: notice.messageId,
              taskId,
              expectedAttempt,
              ...(kind === 'review' ? { expectedSourceDigest: notice.sourceDigest } : {}),
            },
            token,
          );
        };
        const identity = ({
          sessionId,
          generation,
          processInstanceId,
          assignmentId,
          attempt,
          token,
        }: Record<string, unknown>) => ({
          runId,
          taskId,
          sessionId,
          generation,
          processInstanceId,
          assignmentId,
          attempt,
          token,
        });
        const devMcp = await h.loopbackMcp(tokens.contributor);
        const reviewerMcp = await h.loopbackMcp(tokens.other);
        const operatorMcp = await h.loopbackMcp(tokens.operator);
        const statusInput = { contractVersion: '1.0', correlationId: 'ledger-status', runId };
        const status = () => call('status', statusInput);
        const labels = () => h.parent.labels.map(({ name }) => name);
        const ledger = () => h.store.listTaskDecisions(tenant, runId);

        const original = await claim('work', 'dev-before-question', 0);
        const ask = {
          ...envelope('ledger-question'),
          runId,
          taskId,
          sessionId: original.sessionId,
          generation: original.generation,
          question: 'What should readers see when access expires?',
          impactedBoundary: 'Expired access',
        };
        for (const fields of [{}, { reasonCategory: 'tactical_implementation' }]) {
          const invalid = await mcpResult(devMcp, 'question_ask', { ...ask, ...fields });
          expect(invalid.isError).toBe(true);
          expect(invalid.body).toMatchObject({
            code: 'BAD_REQUEST',
            message: expect.stringMatching(/Record tactical choices as Class B decisions/),
          });
        }
        expect(h.comments).toEqual([]);
        const questionInput = { ...ask, reasonCategory: 'user_behavior_scope' };
        const questionResponse = await h.app.inject({
          method: 'POST',
          url: '/v1/shared/questions/ask',
          headers: { authorization: 'Bearer ' + tokens.contributor },
          payload: questionInput,
        });
        expect(questionResponse.statusCode, questionResponse.body).toBe(200);
        const thread = questionResponse.json<GitHubQuestionThread>();
        expect(thread).toMatchObject({
          status: 'open',
          taskId,
          questionCommentId: expect.any(String),
        });
        expect((await mcpResult(devMcp, 'question_ask', questionInput)).body).toEqual(thread);
        const marker = formatQuestionMarker(thread.questionId);
        expect(h.comments.filter(({ body }) => String(body).startsWith(marker))).toHaveLength(1);
        expect(labels()).toContain('needs-author');
        const waiting = await status();
        expect(waiting).toMatchObject({
          waitReason: 'waiting_on_github_author',
          ownerNeeded: true,
          tasks: [{ taskId, state: 'needs_decision', attempt: 0 }],
        });
        const dashboard = () =>
          String(h.comments.find(({ id }) => id === waiting.dashboardCommentId)?.body);
        expect(dashboard()).toContain('Needs Author');

        const secret = Buffer.from('decision-ledger-test-secret');
        config.webhookSecret = secret;
        const issueSnapshot = structuredClone(h.parent);
        const postComment = async (comment: SharedGitHubComment) => {
          if (source === 'polling') {
            comments.push(comment);
            return;
          }
          const user = { login: comment.userLogin, type: comment.userType };
          const body = JSON.stringify({
            action: 'created',
            installation: { id: 10 },
            repository: { id: 20, full_name: 'owner/repo' },
            issue: issueSnapshot,
            sender: user,
            comment: {
              id: Number(comment.id),
              body: comment.body,
              user,
              author_association: comment.authorAssociation,
              created_at: comment.createdAt,
              ...(comment.appCreator ? { performed_via_github_app: { id: 1 } } : {}),
            },
          });
          const webhook = await h.app.inject({
            method: 'POST',
            url: '/v1/shared/webhooks/github/integration',
            payload: body,
            headers: {
              'content-type': 'application/json',
              'x-github-event': 'issue_comment',
              'x-github-delivery': `comment-${comment.id}`,
              'x-hub-signature-256':
                'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
            },
          });
          expect(webhook.statusCode, webhook.body).toBe(202);
        };
        const sync = async (id: string) => {
          if (source === 'webhook') return call('reconcile', { ...envelope(id), runId });
          const result = await mcpResult(operatorMcp, 'question_sync', { ...envelope(id), runId });
          expect(result.isError, JSON.stringify(result.body)).toBe(false);
          return result.body;
        };
        const createdAt = h.clock.now().toISOString();
        const untrusted = [
          {
            ...reply,
            id: '910',
            userLogin: 'public',
            authorAssociation: 'NONE',
            body: 'UNTRUSTED public',
          },
          {
            ...reply,
            id: '911',
            userLogin: 'outside',
            authorAssociation: 'CONTRIBUTOR',
            body: 'UNTRUSTED contributor',
          },
          {
            ...reply,
            id: '912',
            userLogin: 'fixture-app[bot]',
            userType: 'Bot',
            authorAssociation: 'OWNER',
            appCreator: true,
            body: 'UNTRUSTED bot',
          },
          {
            ...reply,
            id: '913',
            userLogin: 'owner',
            authorAssociation: 'OWNER',
            body: 'UNTRUSTED <!-- postbox-question:fake -->',
          },
        ];
        for (const comment of untrusted) {
          await postComment({ ...comment, createdAt });
          await sync('ignore-' + comment.id);
          const stillWaiting = await status();
          expect(stillWaiting).toMatchObject({
            state: waiting.state,
            waitReason: waiting.waitReason,
            ownerNeeded: true,
            tasks: waiting.tasks,
            questions: waiting.questions,
          });
          expect(ledger()).toEqual([]);
          expect(JSON.stringify(stillWaiting)).not.toContain('UNTRUSTED');
          expect(dashboard()).not.toContain('UNTRUSTED');
        }

        const answer: SharedGitHubComment = {
          ...reply,
          id: '914',
          createdAt,
          userLogin: source === 'webhook' ? 'owner' : 'teammate',
          authorAssociation: source === 'webhook' ? 'NONE' : 'COLLABORATOR',
          body: 'Offer renewal.\n```\n<show renewal>',
        };
        await postComment(answer);
        await sync('ingest-authorized');
        await postComment(answer);
        await sync('ingest-replay');
        const resumed = await status();
        expect(resumed).toMatchObject({
          state: 'executing',
          ownerNeeded: false,
          waitReason: 'none',
          questions: [
            { questionId: thread.questionId, status: 'answered', answerCommentId: answer.id },
          ],
          tasks: [{ taskId, state: 'ready' }],
        });
        expect(labels()).toContain('in-dev');
        expect(labels()).not.toContain('needs-author');
        expect(dashboard()).toContain('In Dev');
        const [ruling] = ledger();
        expect(ledger()).toEqual([
          expect.objectContaining({
            taskId,
            decisionClass: 'C',
            decidedBy: `github:@${answer.userLogin}`,
          }),
        ]);
        expect(ruling!.choice).toBe(
          fenceGitHubReplyAsData(answer.userLogin, answer.id, answer.body),
        );
        expect(ruling!.choice.match(/```/g)).toHaveLength(2);

        dev = await registerDev('dev-after-answer');
        const attempt0 = await claim('work', 'dev-after-question', 0);
        expect(attempt0.decisions).toEqual([ruling]);
        const outcome = (
          work: Record<string, unknown>,
          decisions: SharedTacticalDecisionInput[],
        ) => {
          const sourceDigest = hash(`source-${work.attempt}`);
          const evidenceDigest = hash(`evidence-${work.attempt}`);
          return {
            ...envelope(`outcome-${work.attempt}`),
            ...identity(work),
            sourceDigest,
            evidenceDigest,
            outcome: 'completed',
            decisions,
            note: 'Fixes #1',
            checks: [{ name: 'test', status: 'pass', evidenceDigest }],
            artifacts: [
              { kind: 'source', digest: sourceDigest },
              { kind: 'evidence', digest: evidenceDigest },
            ].map((artifact) => ({
              ...artifact,
              uri: `${h.baseUrl}/evidence/${artifact.kind}`,
              shareWithTaskIds: [taskId],
            })),
          };
        };
        const firstChoice = {
          what: 'Use buffering',
          why: 'Readability',
          alternative: 'Use streaming',
        };
        const first = outcome(attempt0, [firstChoice]);
        const firstReport = await mcpResult(devMcp, 'outcome', first);
        expect(firstReport.isError, JSON.stringify(firstReport.body)).toBe(false);
        expect(await call('outcome', first, tokens.contributor)).toEqual(firstReport.body);
        const initialLedger = ledger();
        expect(initialLedger).toEqual(
          expect.arrayContaining([
            ruling,
            expect.objectContaining({
              taskId,
              decisionClass: 'B',
              choice: firstChoice.what,
              rationale: firstChoice.why,
              alternativesRejected: [firstChoice.alternative],
            }),
          ]),
        );
        expect(initialLedger).toHaveLength(2);
        expect(h.store.getSharedRun(tenant, runId)?.coordination?.outcomes).toMatchObject([
          { attempt: 0, note: 'Refs #1', decisions: [firstChoice] },
        ]);
        const review0 = await claim('review', 'review-first', 0);
        expect(review0.decisions).toEqual(initialLedger);
        expect(review0.context).toContain(
          'Reopen them only for a requirement violation or a substantive defect',
        );
        const reviewerStatus = await mcpResult(reviewerMcp, 'status', {
          ...statusInput,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
        });
        expect(reviewerStatus.isError).toBe(false);
        expect(reviewerStatus.body.tasks).toMatchObject([{ taskId, decisions: initialLedger }]);
        const needsWork = {
          ...envelope('needs-work'),
          ...identity(review0),
          sourceDigest: first.sourceDigest,
          evidenceDigest: first.evidenceDigest,
          decision: 'NEEDS_WORK',
          feedback: 'Handle an acceptance edge case',
        };
        const tamper = await mcpResult(reviewerMcp, 'review', {
          ...needsWork,
          decisions: [{ ...firstChoice, why: 'Rewrite the rationale' }],
        });
        expect(tamper.body).toMatchObject({ code: 'BAD_REQUEST' });
        expect((await mcpResult(reviewerMcp, 'review', needsWork)).isError).toBe(false);
        const attempt1 = await claim('work', 'dev-rework', 1);
        expect(attempt1.decisions).toEqual(initialLedger);

        const gitCheckout = join(h.root, 'ledger-checkout');
        const remote = join(h.root, 'ledger-remote.git');
        await mkdir(gitCheckout);
        const git = (...args: string[]) =>
          execFileSync(
            'git',
            [
              '-c',
              'user.name=Ledger fixture',
              '-c',
              'user.email=ledger@example.test',
              '-c',
              'commit.gpgSign=false',
              ...args,
            ],
            { cwd: gitCheckout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim();
        git('init', '--bare', '--object-format=sha1', '-b', 'main', remote);
        git('init', '--object-format=sha1', '-b', 'main');
        git('commit', '--allow-empty', '-m', 'Base');
        const baseSha = git('rev-parse', 'HEAD');
        git('push', remote, `${baseSha}:refs/heads/main`);
        const pool = new PoolInvitesService({
          store,
          database,
          clock: h.clock,
          shared: config,
          coordinatorUrl: h.baseUrl,
          binaryBaseUrl: 'https://artifacts.example/releases',
          verifyGitHubIdentity: async () => null,
          publicationRemote: () => remote,
        });
        const session = {
          scopeId: 'scope',
          runId,
          sessionId: dev.sessionId,
          generation: dev.generation,
        };
        await pool.gitState(tokens.contributor, {
          ...session,
          action: 'pin_run',
          baseBranch: 'main',
          baseSha,
        });
        git('commit', '--allow-empty', '-m', 'Reviewed streaming implementation');
        const reviewedSha = git('rev-parse', 'HEAD');
        const winningChoice = {
          what: 'Use streaming',
          why: 'Bounded memory',
          alternative: 'Use buffering only for tiny input',
        };
        const winning = outcome(attempt1, [{ ...winningChoice, why: `  ${winningChoice.why}  ` }]);
        await pool.gitState(tokens.contributor, {
          ...identity(attempt1),
          scopeId: 'scope',
          action: 'record_attempt',
          baseSha,
          reviewedSha,
          sourceDigest: winning.sourceDigest,
        });
        await call('outcome', winning, tokens.contributor);
        const review1 = await claim('review', 'review-winning-attempt', 1);
        await pool.publication(tokens.other, {
          ...identity(review1),
          scopeId: 'scope',
          action: 'intent',
          baseSha,
          reviewedSha,
          sourceDigest: winning.sourceDigest,
        });
        await call(
          'review',
          {
            ...envelope('final-ship'),
            ...identity(review1),
            sourceDigest: winning.sourceDigest,
            evidenceDigest: winning.evidenceDigest,
            decision: 'SHIP',
            feedback: 'Acceptance edge covered',
          },
          tokens.other,
        );
        const branch = `postbox/run-${runId}`;
        git('push', remote, `${reviewedSha}:refs/heads/${branch}`);
        await pool.publication(tokens.other, {
          scopeId: 'scope',
          runId,
          taskId,
          attempt: 1,
          sessionId: reviewer.sessionId,
          generation: reviewer.generation,
          action: 'confirm',
          reviewedSha,
          integratedSha: reviewedSha,
          sourceDigest: winning.sourceDigest,
        });
        github.getIntegrationRevision = async (_scope, name) => ({
          headSha: git(`--git-dir=${remote}`, 'rev-parse', `refs/heads/${name}`),
          treeSha: git(`--git-dir=${remote}`, 'rev-parse', `refs/heads/${name}^{tree}`),
        });
        const pullRequests: SharedGitHubPullRequest[] = [];
        const deliver = vi.fn(
          async (_scope, input: SharedGitHubPullRequestInput, authorize?: () => void) => {
            authorize?.();
            const pr = { number: 8, url: 'https://github.com/owner/repo/pull/8', ...input };
            pullRequests.push(pr);
            return pr;
          },
        );
        github.listPullRequests = async () => pullRequests;
        github.upsertPullRequest = deliver;
        await call('reconcile', { ...envelope('deliver-ledger'), runId });
        const final = await status();
        const history = ledger();
        expect(history).toHaveLength(3);
        expect(history).toEqual(expect.arrayContaining(initialLedger));
        const winningEntry = history.find(({ choice }) => choice === winningChoice.what)!;
        expect(winningEntry).toMatchObject({
          decisionClass: 'B',
          rationale: winningChoice.why,
          alternativesRejected: [winningChoice.alternative],
        });
        expect(final).toMatchObject({
          state: 'done',
          stage: 'delivered',
          deliveryPr: { prNumber: 8 },
          decisionsDigest: expect.arrayContaining([ruling, winningEntry]),
        });
        expect(final.decisionsDigest).toHaveLength(2);
        expect(labels()).toContain('pr-ready');
        expect(deliver).toHaveBeenCalledTimes(1);
        const body = deliver.mock.calls[0]![1].body;
        expect(body).toContain('## Decisions & Assumptions');
        expect(body).toContain('Use streaming — Bounded memory');
        expect(body).toContain('Offer renewal');
        expect(body).toContain(`github:\\@${answer.userLogin}`);
        expect(body).not.toContain('Use buffering — Readability');
        expect(body).not.toContain('UNTRUSTED');
      } finally {
        if (database) store.close();
        await h.close();
      }
    },
  );

  it('rejects oversized and blank decision payloads and accepts omitted or empty decisions', async () => {
    const h = await coordinationHarness(kind);
    try {
      const worker = await h.loopbackMcp(tokens.contributor);
      const taskIds = [h.ids.a, h.publishFixtureWork('empty-decisions')];
      for (const [index, taskId] of taskIds.entries()) {
        const invite = (await h.inbox('a', 'worker')).find((notice) => notice.taskId === taskId)!;
        const claimed = await h.claim('a', invite, `bounds-claim-${index}`);
        expect(claimed.status).toBe(200);
        const input = await h.outcomeInput(
          claimed.body as unknown as Assignment,
          `bounds-outcome-${index}`,
        );
        for (const artifact of input.artifacts) artifact.shareWithTaskIds = [taskId];
        if (index === 0) {
          const decision = { what: 'Choose a winner', why: 'Efficiency', alternative: 'Keep both' };
          const invalid = [
            Array.from({ length: 13 }, () => decision),
            ...(['what', 'why', 'alternative'] as const).flatMap((field) =>
              ['   ', 'x'.repeat(513)].map((value) => [{ ...decision, [field]: value }]),
            ),
          ];
          for (const [row, decisions] of invalid.entries()) {
            const request = { ...input, ...envelope(`bad-decision-${row}`), decisions };
            const http = await h.request('outcome', request, tokens.contributor);
            const mcp = await mcpResult(worker, 'outcome', request);
            expect(http.status).toBe(400);
            expect(mcp.isError).toBe(true);
            expect(mcp.body).toEqual(http.body);
            expect(mcp.body).toMatchObject({ code: 'BAD_REQUEST' });
          }
          expect(h.store.getTask(tenant, taskId)?.state).toBe('claimed');
          expect((await h.request('outcome', input, tokens.contributor)).status).toBe(200);
        } else {
          const result = await mcpResult(worker, 'outcome', { ...input, decisions: [] });
          expect(result.isError, JSON.stringify(result.body)).toBe(false);
          expect(result.body).not.toHaveProperty('decisions');
        }
        expect(h.store.listTaskDecisions(tenant, h.runId, taskId)).toEqual([]);
      }
    } finally {
      await h.close();
    }
  });

  it('records one run-wide Class C ruling for an authorized scope change and its replay', async () => {
    const h = await coordinationHarness(kind);
    try {
      const reason = 'Should implementation include dormant records?';
      const requested = await h.request('change_request', {
        ...envelope('scope-request'),
        runId: h.runId,
        blocker: {
          classification: 'owner_decision',
          reason,
          affectedTaskIds: [h.ids.a],
          evidenceDigest: hash(reason),
        },
      });
      expect(requested.status, JSON.stringify(requested.body)).toBe(200);
      const decision = {
        ...envelope('scope-decision'),
        runId: h.runId,
        changeRequestId: requested.body.requestId,
        expectedRevision: requested.body.revision,
        decision: 'approved',
        reason: 'Include dormant records',
      };
      const denied = await mcpResult(
        await h.loopbackMcp(tokens.contributor),
        'change_decide',
        decision,
      );
      expect(denied.body).toMatchObject({ code: 'FORBIDDEN' });
      expect(h.store.listTaskDecisions(tenant, h.runId)).toEqual([]);
      const approved = await h.request('change_decide', decision);
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      const replay = await mcpResult(
        await h.loopbackMcp(tokens.operator),
        'change_decide',
        decision,
      );
      expect(replay.isError).toBe(false);
      expect(replay.body).toEqual(approved.body);
      const entries = h.store.listTaskDecisions(tenant, h.runId);
      expect(entries).toEqual([
        expect.objectContaining({
          decisionClass: 'C',
          taskId: null,
          decidedBy: 'user-operator',
          question: reason,
          rationale: decision.reason,
        }),
      ]);
      const status = await h.request('status', {
        contractVersion: '1.0',
        correlationId: 'operator-ledger',
        runId: h.runId,
      });
      expect(status.body.decisionsDigest).toEqual(entries);
    } finally {
      await h.close();
    }
  });
});
