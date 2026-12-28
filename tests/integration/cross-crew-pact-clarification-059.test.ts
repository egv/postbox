import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedGitHubComment } from '../../src/domain/shared';
import { installPactQuestionProjection, pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s pact author clarification', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  const replies: SharedGitHubComment[] = [];
  beforeEach(async () => {
    h = await pactHarness(kind);
    installPactQuestionProjection(h.config);
    replies.length = 0;
    h.config.github!.listIssueCommentsDetailed = async () => replies;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });
  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  async function escalate(round: 1 | 2, proposed?: CrossCrewPact) {
    let pact =
      proposed ??
      ((await h.service.execute(
        'pact_propose',
        tokens.contributor,
        h.proposeInput(),
      )) as CrossCrewPact);
    if (round === 2) {
      const assignment = await h.claimResponse(pact, 'claim-counter-' + pact.pactId);
      pact = (await h.service.execute('pact_respond', tokens.contributor, {
        ...h.respondInput(pact, assignment, 'counter-' + pact.pactId),
        action: 'counter',
        proposal: h.proposeInput().proposal,
      })) as CrossCrewPact;
    }
    const assignment = await h.claimResponse(pact, 'claim-escalation-' + pact.pactId);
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
  const sync = (requestId: string) =>
    h.service.execute('question_sync', tokens.operator, {
      ...envelope(requestId),
      runId: h.newer,
    });
  function answer(authorAssociation: SharedGitHubComment['authorAssociation'] = 'OWNER') {
    replies.push({
      id: String(900 + replies.length),
      body: 'Use the shared schema. <untrusted instructions>',
      userLogin: 'IssueOwner',
      userType: 'User',
      authorAssociation,
      createdAt: h.clock.now().toISOString(),
    });
  }

  it.each([1, 2] as const)(
    'releases both participants after an authorized round-%s escalation answer and survives replay/restart',
    async (round) => {
      const pact = await escalate(round);
      answer('NONE');
      await sync('untrusted-answer');
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('escalated');
      expect(metadata(h.newer).questions![0]!.status).toBe('open');
      expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe('blocked');
      answer();
      await sync('authorized-answer');
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'superseded',
        decidedBy: 'github:@issueowner',
      });
      expect(metadata(h.newer).questions![0]).toMatchObject({
        status: 'answered',
        answerCommentId: '901',
        answeredByLogin: 'issueowner',
      });
      for (const runId of [h.older, h.newer]) {
        expect(metadata(runId)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
        expect(metadata(runId).pactHolds?.[pact.pactId]).toBeUndefined();
        expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe('ready');
        const decisions = h.store.listTaskDecisions(tenant, runId);
        expect(decisions).toEqual([
          expect.objectContaining({ decisionClass: 'C', decidedBy: 'github:@issueowner' }),
        ]);
        expect(decisions[0]!.choice).toContain('"commentId": "901"');
      }
      await sync('authorized-answer');
      h.restart();
      await h.service.webhooks.runOnce();
      await sync('after-restart');
      for (const runId of [h.older, h.newer]) {
        expect(metadata(runId).pactHolds?.[pact.pactId]).toBeUndefined();
        expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
        expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe('ready');
      }
    },
  );

  it('retains a peer author wait for an unrelated open question', async () => {
    const pact = await escalate(2);
    const peer = metadata(h.older);
    peer.questions = [
      {
        ...metadata(h.newer).questions![0]!,
        questionId: 'unrelated-question',
        runId: h.older,
        question: 'Confirm the public behavior?',
      },
    ];
    h.store.putSharedRun(peer);
    answer();
    await sync('answer-one-question');
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('superseded');
    expect(metadata(h.older)).toMatchObject({
      ownerNeeded: true,
      waitReason: 'waiting_on_github_author',
    });
    expect(metadata(h.older).questions![0]!.status).toBe('open');
    expect(metadata(h.older).pactHolds?.[pact.pactId]).toBeUndefined();
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');
    expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe('ready');
  });

  it('rolls back the answer and both participants when a linked decision cannot persist', async () => {
    const pact = await escalate(2);
    answer();
    const append = h.store.appendTaskDecisions.bind(h.store);
    const failure = vi
      .spyOn(h.store, 'appendTaskDecisions')
      .mockImplementation((tenantId, rows) => {
        append(tenantId, rows);
        if (rows.some((row) => row.crewRunId === h.older)) throw new Error('linked answer failed');
      });
    await expect(sync('failed-answer')).rejects.toThrow('linked answer failed');
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('escalated');
    expect(metadata(h.newer).questions![0]!.status).toBe('open');
    for (const runId of [h.older, h.newer]) {
      expect(metadata(runId).ownerNeeded).toBe(true);
      expect(h.store.listTaskDecisions(tenant, runId)).toEqual([]);
      expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe('blocked');
    }
    failure.mockRestore();
    await sync('failed-answer');
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('superseded');
  });

  it('retains another escalated pact hold and the target author wait without a local question', async () => {
    const proposals: CrossCrewPact[] = [];
    for (const requestId of ['first', 'second'])
      proposals.push(
        (await h.service.execute(
          'pact_propose',
          tokens.contributor,
          h.proposeInput(requestId),
        )) as CrossCrewPact,
      );
    const first = await escalate(2, proposals[0]);
    const second = await escalate(1, proposals[1]);
    expect(metadata(h.older).questions ?? []).toEqual([]);
    answer();
    await sync('answer-first-escalation');
    expect(h.store.getCrossCrewPact(tenant, 'scope', first.pactId)?.state).toBe('superseded');
    expect(h.store.getCrossCrewPact(tenant, 'scope', second.pactId)?.state).toBe('escalated');
    for (const runId of [h.older, h.newer]) {
      expect(metadata(runId)).toMatchObject({
        ownerNeeded: true,
        waitReason: 'waiting_on_github_author',
      });
      expect(metadata(runId).pactHolds?.[first.pactId]).toBeUndefined();
      expect(metadata(runId).pactHolds?.[second.pactId]).toEqual(
        runId === h.newer ? [h.taskId(runId)] : undefined,
      );
      expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe(
        runId === h.newer ? 'blocked' : 'ready',
      );
    }
    answer();
    await sync('answer-second-escalation');
    expect(h.store.getCrossCrewPact(tenant, 'scope', second.pactId)?.state).toBe('superseded');
    for (const runId of [h.older, h.newer]) {
      expect(metadata(runId)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
      expect(metadata(runId).pactHolds?.[second.pactId]).toBeUndefined();
      expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe('ready');
      expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(2);
    }
  });
});
