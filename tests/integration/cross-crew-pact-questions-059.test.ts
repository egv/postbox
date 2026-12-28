import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedGitHubComment } from '../../src/domain/shared';
import type { CrossCrewPactRun } from '../../src/services/cross-crew-pacts';
import { installPactQuestionProjection, pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s pact clarification recovery', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  const answers = new Map<number, SharedGitHubComment[]>();
  beforeEach(async () => {
    h = await pactHarness(kind);
    answers.clear();
    installPactQuestionProjection(h.config);
    h.config.github!.getIssueDetails = async (scope, number) => ({
      ...(await h.config.github!.getIssue(scope, number)),
      authorLogin: 'owner',
      assigneeLogins: [],
    });
    h.config.github!.listIssueCommentsDetailed = async (_scope, number) =>
      answers.get(number) ?? [];
  });
  afterEach(async () => {
    await h?.close();
  });

  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)! as CrossCrewPactRun;
  const propose = (requestId = 'pact-propose') =>
    h.service.execute(
      'pact_propose',
      tokens.contributor,
      h.proposeInput(requestId),
    ) as Promise<CrossCrewPact>;
  async function escalate(record?: CrossCrewPact) {
    const pact = record ?? (await propose());
    const assignment = await h.claimResponse(pact, 'claim-' + pact.pactId);
    return (await h.service.execute('pact_respond', tokens.contributor, {
      ...h.respondInput(pact, assignment, 'escalate-' + pact.pactId),
      action: 'escalate',
      escalation: {
        reason: 'Parents disagree',
        reasonCategory: 'architecture_or_schema_boundary',
        question: 'Which schema should both crews use?',
        impactedBoundary: 'Shared billing schema',
      },
    })) as CrossCrewPact;
  }
  async function answer(runId: string, requestId: string, commentId?: string) {
    const number = metadata(runId).projection!.parentIssueNumber;
    answers.set(number, [
      {
        id: commentId ?? String(1000 + number),
        body: 'Use the approved schema and continue the scoped work.',
        userLogin: 'owner',
        userType: 'User',
        authorAssociation: 'OWNER',
        createdAt: h.clock.now().toISOString(),
      },
    ]);
    return h.service.execute('question_sync', tokens.operator, {
      ...envelope(requestId),
      runId,
    });
  }

  it.each(['peer first', 'pact first'] as const)(
    'resumes a question-paused peer after its final answer (%s), including after restart',
    async (order) => {
      const pact = await escalate();
      await h.service.execute('question_ask', tokens.operator, {
        ...envelope('peer-question'),
        runId: h.older,
        question: 'Which consumer behavior should this run preserve?',
        reasonCategory: 'architecture_or_schema_boundary',
        impactedBoundary: 'Consumer behavior',
      });
      expect(h.store.getCrewRun(tenant, h.older)?.state).toBe('paused');

      const first = order === 'peer first' ? h.older : h.newer;
      const last = first === h.older ? h.newer : h.older;
      await answer(first, 'first-answer');
      expect(h.store.getCrewRun(tenant, h.older)?.state).toBe('paused');
      expect(metadata(h.older)).toMatchObject({
        ownerNeeded: true,
        waitReason: 'waiting_on_github_author',
      });
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe(
        order === 'peer first' ? 'escalated' : 'superseded',
      );

      h.restart();
      await answer(last, 'last-answer');
      for (const runId of [h.older, h.newer]) {
        expect(metadata(runId)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
        expect(metadata(runId).pactHolds?.[pact.pactId]).toBeUndefined();
        expect(metadata(runId).pactQuestions?.[pact.pactId]).toBeUndefined();
        expect(h.store.getCrewRun(tenant, runId)?.state).toBe('executing');
        expect(h.store.getTask(tenant, h.taskId(runId))?.state).toBe('ready');
        expect(
          metadata(runId).coordination!.invitations.some(
            (row) =>
              row.kind === 'work' && row.taskId === h.taskId(runId) && row.state === 'active',
          ),
        ).toBe(true);
      }
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'superseded',
        decidedBy: 'github:@owner',
      });
      h.restart();
      await answer(last, 'repeated-answer');
      expect(h.store.getCrewRun(tenant, h.older)?.state).toBe('executing');
      expect(
        h.store.listTaskDecisions(tenant, h.older).filter((row) => row.decisionClass === 'C'),
      ).toHaveLength(2);
      expect(
        h.store.listTaskDecisions(tenant, h.newer).filter((row) => row.decisionClass === 'C'),
      ).toHaveLength(1);
    },
  );

  it('preserves a peer pause that was not caused by a run-wide question', async () => {
    const pact = await escalate();
    const peer = h.store.getCrewRun(tenant, h.older)!;
    h.store.updateCrewRun({ ...peer, state: 'paused' });
    await answer(h.newer, 'pact-answer');
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('superseded');
    expect(metadata(h.older)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
    expect(h.store.getCrewRun(tenant, h.older)?.state).toBe('paused');
  });

  it('keeps a question-paused peer parked until every escalation is answered', async () => {
    const first = await propose('first-pact');
    const second = await propose('second-pact');
    await escalate(first);
    await escalate(second);
    await h.service.execute('question_ask', tokens.operator, {
      ...envelope('peer-question'),
      runId: h.older,
      question: 'Which consumer behavior should this run preserve?',
      reasonCategory: 'architecture_or_schema_boundary',
      impactedBoundary: 'Consumer behavior',
    });
    await answer(h.older, 'peer-answer');
    await answer(h.newer, 'first-pact-answer');
    expect(h.store.getCrossCrewPact(tenant, 'scope', first.pactId)?.state).toBe('superseded');
    expect(h.store.getCrossCrewPact(tenant, 'scope', second.pactId)?.state).toBe('escalated');
    for (const runId of [h.older, h.newer]) {
      expect(metadata(runId)).toMatchObject({
        ownerNeeded: true,
        waitReason: 'waiting_on_github_author',
      });
      expect(metadata(runId).pactQuestions?.[first.pactId]).toBeUndefined();
      expect(metadata(runId).pactQuestions?.[second.pactId]).toBeDefined();
    }
    expect(h.store.getCrewRun(tenant, h.older)?.state).toBe('paused');
    expect(metadata(h.newer).pactHolds?.[second.pactId]).toContain(h.taskId(h.newer));
    expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('blocked');

    h.restart();
    await answer(h.newer, 'second-pact-answer', '2000');
    expect(h.store.getCrossCrewPact(tenant, 'scope', second.pactId)?.state).toBe('superseded');
    for (const runId of [h.older, h.newer]) {
      expect(metadata(runId)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
      expect(h.store.getCrewRun(tenant, runId)?.state).toBe('executing');
      expect(h.store.getTask(tenant, h.taskId(runId))?.state).toBe('ready');
      expect(metadata(runId).pactHolds?.[second.pactId]).toBeUndefined();
    }
  });

  it('does not resume a question-paused peer while repository reconciliation is blocked', async () => {
    const pact = await escalate();
    await h.service.execute('question_ask', tokens.operator, {
      ...envelope('peer-question'),
      runId: h.older,
      question: 'Which consumer behavior should this run preserve?',
      reasonCategory: 'architecture_or_schema_boundary',
      impactedBoundary: 'Consumer behavior',
    });
    await answer(h.older, 'peer-answer');
    const peer = metadata(h.older);
    peer.reconciliation = { blocked: 'repository_revoked', decisions: {} };
    h.store.putSharedRun(peer);

    await answer(h.newer, 'pact-answer');
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('superseded');
    expect(metadata(h.older).pactHolds?.[pact.pactId]).toBeUndefined();
    expect(h.store.getCrewRun(tenant, h.older)?.state).toBe('paused');
    expect(metadata(h.older).reconciliation?.blocked).toBe('repository_revoked');
  });
});
