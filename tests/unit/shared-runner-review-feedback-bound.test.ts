import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { SharedRunner } from '../../src/adapters/shared-runner';
import { canonicalCrewPayload } from '../../src/store/store';

const reviewedSha = 'b'.repeat(40);
const verdict = { decision: 'NEEDS_WORK', findings: [] };
type ReviewJob = Parameters<SharedRunner['executeTurnkey']>[0];

async function review(feedback: string) {
  const slot = { path: process.cwd(), baseSha: 'a'.repeat(40), reviewedSha };
  const executeTurn = vi.fn<ProviderDriver['executeTurn']>().mockResolvedValue({
    kind: 'completed',
    sessionId: null,
    outcome: { ...verdict, feedback },
  });
  const driver: ProviderDriver = {
    id: 'codex',
    executeTurn,
    detect: vi.fn(),
    classifyQuotaError: vi.fn(),
  };
  const job = {
    assignment: {
      kind: 'review',
      assignmentId: 'assignment-1',
      sessionId: 'session-1',
      generation: 1,
      runId: 'run-1',
      taskId: 'task-1',
      attempt: 0,
      processInstanceId: 'process-1',
      token: 't'.repeat(43),
      sourceDigest: 'c'.repeat(64),
    },
    invitation: { messageId: 'message-1', correlationId: 'correlation-1' },
    workspace: { repositoryId: '20' },
    profile: { role: 'reviewer' },
    controller: new AbortController(),
  } as ReviewJob;
  // Exercise the real prompt, verdict and ReviewInput checks without a checkout or coordinator.
  const runner: { executeTurnkey: SharedRunner['executeTurnkey'] } = Object.assign(
    Object.create(SharedRunner.prototype),
    {
      config: { scopeId: 'scope-1' },
      options: {},
      bootId: 'boot-1',
      pool: {
        claimReview: async () => slot,
        verifySlot: vi.fn(),
        completeReview: vi.fn(),
        release: vi.fn(),
      },
      sessions: {
        config: { reworkAffinitySeconds: 0 },
        beginReview: () => ({ id: 'review-1' }),
        assertReviewTarget: vi.fn(),
        releaseReview: vi.fn(),
      },
      canStart: async () => true,
      loadTurnkeyCharter: vi.fn(),
      prepareTurnkeyRun: async () => slot,
      turnkeyReviewEvidence: async () => slot,
      verifyArtifacts: vi.fn(),
      selectTurnkey: () => ({ allowed: true, driver, candidate: {}, fallbackIndex: 0 }),
      event: vi.fn(),
      submitPending: vi.fn(),
    },
  );
  await runner.executeTurnkey(job, {
    driver,
    postboxHome: slot.path,
    repoScope: 'owner/repo',
    remoteUrl: 'https://example.invalid/repo',
  });
  expect(job.pending?.operation).toBe('review');
  return { prompt: executeTurn.mock.calls[0]![0].prompt, body: job.pending!.body };
}

describe('turnkey review feedback', () => {
  it('asks the reviewer for concise feedback within the character limit', async () => {
    const { prompt } = await review('Fix the missing check.');
    expect(prompt).toMatch(/"feedback" concise.*<= 2048 characters/);
  });

  it.each([2049, 2501])('bounds %i characters before validation and hashing', async (length) => {
    const { body } = await review('  ' + 'x'.repeat(length) + '\n');
    const feedback = 'x'.repeat(2045) + '...';
    expect(body.feedback).toBe(feedback);
    expect(body.evidenceDigest).toBe(
      createHash('sha256')
        .update(canonicalCrewPayload({ reviewedSha, ...verdict, feedback }))
        .digest('hex'),
    );
  });

  it('drops a surrogate pair that straddles the cut', async () => {
    const prefix = 'x'.repeat(2044);
    const { body } = await review(prefix + '😀abcd');
    expect(body.feedback).toBe(prefix + '...');
  });

  it('bounds UTF-16 length even when the code point count fits', async () => {
    const { body } = await review('😀'.repeat(1025));
    expect(body.feedback).toBe('😀'.repeat(1022) + '...');
  });

  it.each([1, 2047, 2048])('preserves %i characters after trimming', async (length) => {
    const feedback = 'x'.repeat(length);
    const { body } = await review(' \t' + feedback + '\n');
    expect(body.feedback).toBe(feedback);
  });

  it.each(['', ' \t\n'])('rejects blank feedback %j', async (feedback) => {
    await expect(review(feedback)).rejects.toThrow('invalid turnkey review outcome');
  });
});
