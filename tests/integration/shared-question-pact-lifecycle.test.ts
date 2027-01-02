import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedGitHubComment } from '../../src/domain/shared';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { installPactQuestionProjection, pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, tenant, tokens } from '../helpers/shared-026';
import type { Assignment } from '../helpers/shared-026.coordination';

describe.each(['memory', 'sqlite'] as const)('%s pact clarification lifecycle', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  let replies: Array<SharedGitHubComment & { issueNumber: number }>;
  let operator: FactoryOperatorService;
  let request = 0;
  beforeEach(async () => {
    h = await pactHarness(kind);
    installPactQuestionProjection(h.config);
    replies = [];
    operator = new FactoryOperatorService(h.services);
    const github = h.config.github!;
    github.getIssueDetails = async (scope, number) => ({
      ...(await github.getIssue(scope, number)),
      authorLogin: 'owner',
      assigneeLogins: [],
    });
    github.listIssueCommentsDetailed = async (_scope, number) =>
      replies.filter((reply) => reply.issueNumber === number);
  });
  afterEach(async () => h?.close());

  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  const run = (runId: string) => h.store.getCrewRun(tenant, runId)!;
  const sync = (runId: string) =>
    h.service.execute('question_sync', tokens.operator, {
      ...envelope(`sync-${++request}`),
      runId,
    });
  const answer = (runId: string, userLogin = 'owner') => {
    replies.push({
      id: String(10000 + ++request),
      issueNumber: metadata(runId).projection!.parentIssueNumber,
      body: 'Keep both tasks within their separate existing territories.',
      userLogin,
      userType: 'User',
      authorAssociation: 'NONE',
      createdAt: h.clock.now().toISOString(),
    });
  };
  const ask = (runId: string, taskId?: string) =>
    h.service.execute('question_ask', tokens.operator, {
      ...envelope(`ask-${++request}`),
      runId,
      ...(taskId ? { taskId } : {}),
      question: 'Which boundary should this task preserve?',
      impactedBoundary: 'Shared billing schema',
      reasonCategory: 'architecture_or_schema_boundary',
    });
  const pause = (runId: string) =>
    operator.execute(
      'factory_run_control',
      tokens.operator,
      { runId, action: 'pause' },
      `pause-${++request}`,
    );

  async function escalate(beforeResponse?: () => Promise<unknown>) {
    const pact = (await h.service.execute(
      'pact_propose',
      tokens.contributor,
      h.proposeInput(),
    )) as CrossCrewPact;
    const assignment = await h.claimResponse(pact);
    await beforeResponse?.();
    await h.service.execute('pact_respond', tokens.contributor, {
      ...h.respondInput(pact, assignment),
      action: 'escalate',
      escalation: {
        reason: 'Parents disagree',
        reasonCategory: 'architecture_or_schema_boundary',
        question: 'Which schema should both crews use?',
        impactedBoundary: 'Shared billing schema',
      },
    });
    return pact;
  }

  it.each([1, 3])(
    'restores worker triage after an unrelated answer until operator retry at cap %i',
    async (cap) => {
      const runId = h.newer;
      const taskId = h.taskId(runId);
      const crew = run(runId);
      h.store.updateCrewRun({ ...crew, config: { ...crew.config, reviewIterationCap: cap } });
      const lastAttempt = cap === 1 ? 0 : 1;
      for (let attempt = 0; attempt <= lastAttempt; attempt++) {
        const invitation = metadata(runId).coordination!.invitations.find(
          (entry) => entry.taskId === taskId && entry.kind === 'work' && entry.state === 'active',
        )!;
        const worker = (await h.service.execute('claim', tokens.contributor, {
          ...envelope('claim-worker-' + attempt),
          ...h.session,
          runId,
          taskId,
          kind: 'work',
          expectedAttempt: attempt,
          invitationMessageId: invitation.messageId,
          processInstanceId: 'worker-' + attempt,
        })) as Assignment;
        await h.service.execute('outcome', tokens.contributor, {
          ...envelope('fail-worker-' + attempt),
          ...h.session,
          runId,
          taskId,
          attempt,
          assignmentId: worker.assignmentId,
          processInstanceId: worker.processInstanceId,
          token: worker.token,
          outcome: 'failed',
          note: 'tests failed',
          evidenceDigest: hash('failure-' + attempt),
        });
      }
      expect(metadata(runId).waitReason).toBe('waiting_on_operator_triage');
      await ask(runId, h.taskId(runId, 'independent'));
      await h.service.webhooks.runOnce();
      expect(metadata(runId)).toMatchObject({
        waitReason: 'waiting_on_github_author',
        ownerNeeded: true,
      });
      answer(runId);
      await expect(sync(runId)).resolves.toMatchObject({
        questions: [{ status: 'answered' }],
        waitReason: 'waiting_on_operator_triage',
        ownerNeeded: false,
      });
      await h.service.webhooks.runOnce();
      expect(metadata(runId).waitReason).toBe('waiting_on_operator_triage');
      expect(h.store.getTask(tenant, taskId)).toMatchObject({
        state: 'needs_human',
        attempt: lastAttempt,
      });

      await operator.execute(
        'factory_task_retry',
        tokens.operator,
        { runId, taskId },
        'retry-worker',
      );
      await h.service.webhooks.runOnce();
      expect(h.store.getTask(tenant, taskId)).toMatchObject({
        state: 'ready',
        attempt: lastAttempt + 1,
      });
      expect(metadata(runId).waitReason).toBe('none');
      expect(metadata(runId)).not.toHaveProperty('workerAttention');
    },
  );

  it('resolves both participants only after an authorized answer and keeps the resolution durable', async () => {
    const pact = await escalate();
    for (const runId of [h.newer, h.older]) {
      expect(metadata(runId).ownerNeeded).toBe(true);
      expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe('blocked');
    }
    answer(h.newer, 'stranger');
    await sync(h.newer);
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)!.state).toBe('escalated');
    answer(h.newer);
    await sync(h.newer);
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)!.state).toBe('superseded');
    expect(metadata(h.newer).questions![0]).toMatchObject({
      status: 'answered',
      answeredByLogin: 'owner',
    });
    for (const runId of [h.newer, h.older]) {
      expect(metadata(runId).pactQuestions?.[pact.pactId]).toBeUndefined();
      expect(metadata(runId).pactHolds?.[pact.pactId]).toBeUndefined();
      expect(metadata(runId)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
      expect(h.store.getTask(tenant, h.taskId(runId))!.state).toBe('ready');
      expect(h.store.listTaskDecisions(tenant, runId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ decisionClass: 'C', decidedBy: 'github:@owner' }),
        ]),
      );
    }
    const decisions = h.store.listTaskDecisions(tenant, h.newer);
    h.restart();
    await sync(h.newer);
    expect(h.store.listTaskDecisions(tenant, h.newer)).toEqual(decisions);
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)!.state).toBe('superseded');
  });

  it('preserves a peer task question and manual pause when resolving the shared escalation', async () => {
    const pact = await escalate();
    await ask(h.older, h.taskId(h.older));
    answer(h.newer);
    await sync(h.newer);
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)!.state).toBe('superseded');
    expect(metadata(h.older).questions![0]!.status).toBe('open');
    expect(metadata(h.older).ownerNeeded).toBe(true);
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');
    await pause(h.older);
    answer(h.older);
    await sync(h.older);
    expect(metadata(h.older).ownerNeeded).toBe(false);
    expect(run(h.older)).toMatchObject({ state: 'paused', summary: { manualPause: true } });
  });

  it('does not let a historical answered run question resume a later operator pause', async () => {
    await ask(h.newer);
    const questionId = metadata(h.newer).questions![0]!.questionId;
    expect(metadata(h.newer).pausedByQuestionId).toBe(questionId);
    answer(h.newer);
    await sync(h.newer);
    expect(run(h.newer).state).toBe('executing');
    expect(metadata(h.newer).pausedByQuestionId).toBeUndefined();
    await pause(h.newer);
    await ask(h.newer, h.taskId(h.newer));
    answer(h.newer);
    await sync(h.newer);
    expect(metadata(h.newer).questions!.every((question) => question.status === 'answered')).toBe(
      true,
    );
    expect(run(h.newer)).toMatchObject({ state: 'paused', summary: { manualPause: true } });
    await operator.execute(
      'factory_run_control',
      tokens.operator,
      { runId: h.newer, action: 'resume' },
      `resume-${++request}`,
    );
    expect(run(h.newer).state).toBe('executing');
  });

  it('restores queued planning on explicit resume after an answer arrives during a manual pause', async () => {
    const { runId } = (await h.service.execute('admit', tokens.operator, {
      ...envelope(`admit-planning-${++request}`),
      scopeId: 'scope',
      parentIssueId: '32',
      parentIssueNumber: 32,
    })) as { runId: string };
    const planner = await h.claim(h.claimInput(runId, `claim-planning-${++request}`));
    await h.service.execute('question_ask', tokens.contributor, {
      ...envelope(`ask-planning-${++request}`),
      ...h.session,
      runId,
      question: 'Which boundary should this plan preserve?',
      impactedBoundary: 'Shared billing schema',
      reasonCategory: 'architecture_or_schema_boundary',
    });
    await pause(runId);
    const resume = () =>
      operator.execute(
        'factory_run_control',
        tokens.operator,
        { runId, action: 'resume' },
        `resume-${++request}`,
      );
    await expect(resume()).rejects.toMatchObject({ code: 'CONFLICT' });
    answer(runId);
    await sync(runId);
    expect(run(runId)).toMatchObject({ state: 'paused', summary: { manualPause: true } });
    expect(metadata(runId)).toMatchObject({
      planningState: 'queued',
      planningAttempt: planner.planningAttempt + 1,
      ownerNeeded: false,
      waitReason: 'waiting_on_operator_triage',
    });
    expect(h.store.listTasks(runId)).toHaveLength(0);
    expect(metadata(runId).coordination!.assignments).toEqual([
      expect.objectContaining({ assignmentId: planner.assignmentId, state: 'fenced' }),
    ]);
    expect(
      metadata(runId).coordination!.invitations.filter(
        (invitation) => invitation.state === 'active',
      ),
    ).toHaveLength(0);

    await resume();
    expect(run(runId).state).toBe('planning');
    expect(run(runId).summary?.manualPause).toBeUndefined();
    expect(metadata(runId)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
    const invitations = metadata(runId).coordination!.invitations.filter(
      (invitation) => invitation.state === 'active',
    );
    expect(invitations).toEqual([
      expect.objectContaining({ kind: 'planning', planningAttempt: planner.planningAttempt + 1 }),
    ]);
    await resume();
    expect(
      metadata(runId).coordination!.invitations.filter(
        (invitation) => invitation.state === 'active',
      ),
    ).toEqual(invitations);
    const resumedPlanner = await h.claim(h.claimInput(runId, `claim-resumed-${++request}`));
    await h.plan(resumedPlanner);
    expect(run(runId).state).toBe('executing');
    expect(h.store.listTasks(runId)).toHaveLength(3);
  });

  it('keeps queued planning paused until a linked pact question is also resolved', async () => {
    await escalate(() => ask(h.older));
    await pause(h.older);
    answer(h.older);
    await sync(h.older);
    expect(metadata(h.older).questions!.every((question) => question.status === 'answered')).toBe(
      true,
    );
    expect(metadata(h.older).planningState).toBe('queued');
    const resume = () =>
      operator.execute(
        'factory_run_control',
        tokens.operator,
        { runId: h.older, action: 'resume' },
        `resume-${++request}`,
      );
    await expect(resume()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(run(h.older)).toMatchObject({ state: 'paused', summary: { manualPause: true } });
    expect(
      metadata(h.older).coordination!.invitations.some(
        (invitation) => invitation.kind === 'planning' && invitation.state === 'active',
      ),
    ).toBe(false);
    answer(h.newer);
    await sync(h.newer);
    await resume();
    expect(run(h.older).state).toBe('executing');
    expect(
      metadata(h.older).coordination!.invitations.some(
        (invitation) => invitation.kind === 'planning' && invitation.state === 'active',
      ),
    ).toBe(true);
  });

  it('retains the question pause until both the original question and pact escalation are answered', async () => {
    const pact = await escalate(() => ask(h.newer));
    const [original, escalation] = metadata(h.newer).questions!;
    expect(metadata(h.newer).pausedByQuestionId).toBe(original!.questionId);
    expect(metadata(h.newer).planningState).toBe('queued');
    answer(h.newer);
    await sync(h.newer);
    expect(metadata(h.newer).questions).toEqual([
      expect.objectContaining({ questionId: original!.questionId, status: 'answered' }),
      expect.objectContaining({ questionId: escalation!.questionId, status: 'open' }),
    ]);
    expect(metadata(h.newer).pausedByQuestionId).toBeDefined();
    expect(run(h.newer).state).toBe('paused');
    expect(metadata(h.newer)).toMatchObject({
      ownerNeeded: true,
      waitReason: 'waiting_on_github_author',
      planningState: 'queued',
    });
    expect(
      metadata(h.newer).coordination!.invitations.some(
        (invitation) => invitation.kind === 'planning' && invitation.state === 'active',
      ),
    ).toBe(false);
    h.restart();
    answer(h.newer);
    await sync(h.newer);
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)!.state).toBe('superseded');
    expect(run(h.newer).state).toBe('executing');
    expect(metadata(h.newer).pausedByQuestionId).toBeUndefined();
    expect(metadata(h.newer)).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
    expect(
      metadata(h.newer).coordination!.invitations.some(
        (invitation) => invitation.kind === 'planning' && invitation.state === 'active',
      ),
    ).toBe(true);
  });

  it.each([
    { questionKind: 'run', manualPause: false },
    { questionKind: 'pact', manualPause: false },
    { questionKind: 'run', manualPause: true },
    { questionKind: 'pact', manualPause: true },
  ] as const)(
    'recovers a legacy $questionKind question pause with manualPause=$manualPause',
    async ({ questionKind, manualPause }) => {
      if (questionKind === 'run') await ask(h.newer);
      else {
        await escalate(() => ask(h.newer));
        answer(h.newer);
        await sync(h.newer);
      }
      if (manualPause) await pause(h.newer);
      // Older records have the question and paused run, without explicit ownership.
      expect(run(h.newer).state).toBe('paused');
      const legacy = metadata(h.newer);
      expect(legacy.planningState).toBe('queued');
      expect(legacy.questions!.filter((question) => question.status === 'open')).toHaveLength(1);
      delete legacy.pausedByQuestionId;
      h.store.putSharedRun(legacy);
      h.restart();
      answer(h.newer);
      await sync(h.newer);
      expect(metadata(h.newer).questions!.every((question) => question.status === 'answered')).toBe(
        true,
      );
      expect(metadata(h.newer).pausedByQuestionId).toBeUndefined();
      expect(metadata(h.newer).ownerNeeded).toBe(false);
      expect(run(h.newer).state).toBe(manualPause ? 'paused' : 'executing');
      expect(metadata(h.newer).waitReason).toBe(
        manualPause ? 'waiting_on_operator_triage' : 'none',
      );
      expect(
        metadata(h.newer).coordination!.invitations.some(
          (invitation) => invitation.kind === 'planning' && invitation.state === 'active',
        ),
      ).toBe(!manualPause);
    },
  );

  it('does not infer legacy pause ownership from a historical run question when answering a task question', async () => {
    await ask(h.newer);
    answer(h.newer);
    await sync(h.newer);
    expect(metadata(h.newer).questions![0]!.status).toBe('answered');
    expect(metadata(h.newer).pausedByQuestionId).toBeUndefined();
    // A legacy pause of unknown origin must not be attributed to an old answer.
    h.store.updateCrewRun({ ...run(h.newer), state: 'paused' });
    await ask(h.newer, h.taskId(h.newer));
    h.restart();
    answer(h.newer);
    await sync(h.newer);
    expect(metadata(h.newer).questions!.every((question) => question.status === 'answered')).toBe(
      true,
    );
    expect(run(h.newer).summary?.manualPause).not.toBe(true);
    expect(run(h.newer).state).toBe('paused');
  });

  it.each(['before', 'after'] as const)(
    'keeps operator ownership when paused %s opening a run question',
    async (timing) => {
      if (timing === 'before') await pause(h.newer);
      await ask(h.newer);
      if (timing === 'after') await pause(h.newer);
      answer(h.newer);
      await sync(h.newer);
      expect(metadata(h.newer).pausedByQuestionId).toBeUndefined();
      expect(run(h.newer)).toMatchObject({ state: 'paused', summary: { manualPause: true } });
    },
  );
});
