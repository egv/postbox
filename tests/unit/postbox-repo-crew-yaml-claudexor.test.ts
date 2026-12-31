import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ClaudexorDriver,
  parseTarget,
  readWorktreeCrewRoleTarget,
  type ClaudexorResolvedTurnTarget,
} from '../../src/adapters/providers/claudexor';
import type { ProviderDriver } from '../../src/adapters/providers/types';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { WorktreeSlot } from '../../src/adapters/worktree-slots';
import { validateCrewFileConfig } from '../../src/services/project-config';

describe('egv/postbox & egv/fleetos .postbox/crew.yaml claudexor role resolution', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function writeCrewYaml(yamlText: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'postbox-crew-yaml-qa-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, '.postbox'), { recursive: true });
    writeFileSync(join(dir, '.postbox', 'crew.yaml'), yamlText, 'utf8');
    return dir;
  }

  it('validates egv/postbox .postbox/crew.yaml and routes planner to agy while routing reviewer and qa to codex worker target', async () => {
    const repoRoot = process.cwd();
    const raw = readFileSync(join(repoRoot, '.postbox', 'crew.yaml'), 'utf8');
    const validated = validateCrewFileConfig(parseYaml(raw));
    expect(validated.maxParallelWorkers).toBe(2);

    await expect(readWorktreeCrewRoleTarget(repoRoot, 'planner')).resolves.toEqual({
      target: 'agy/gemini-4-neon',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(repoRoot, 'worker')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(repoRoot, 'reviewer')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(repoRoot, 'reviewer', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(repoRoot, 'qa')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(repoRoot, 'qa', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
  });

  it('resolves egv/fleetos crew.yaml (planner agy, worker codex, reviewer agy, no roles.qa) with planner on agy and reviewer + qa on codex', async () => {
    const dir = writeCrewYaml(
      [
        'maxParallelWorkers: 4',
        'roles:',
        '  planner:',
        '    provider: acp-antigravity',
        '    model: gemini-4-neon',
        '    reasoningLevel: high',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: high',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: high',
      ].join('\n'),
    );

    await expect(readWorktreeCrewRoleTarget(dir, 'planner', 'agy')).resolves.toEqual({
      target: 'agy/gemini-4-neon',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(dir, 'reviewer', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(dir, 'qa', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
  });

  it('uses explicit roles.reviewer and roles.qa when they target codex or claude, and preserves reviewer effort on fallback', async () => {
    const codexQaDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: high',
        '  reviewer:',
        '    provider: codex',
        '    model: gpt-6.3-astra',
        '    reasoningLevel: max',
        '  qa:',
        '    provider: codex',
        '    model: gpt-6.3-astra',
        '    reasoningLevel: xhigh',
      ].join('\n'),
    );
    await expect(readWorktreeCrewRoleTarget(codexQaDir, 'reviewer', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'max',
    });
    await expect(readWorktreeCrewRoleTarget(codexQaDir, 'qa', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'xhigh',
    });

    const claudeReviewerAndQaDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: high',
        '  reviewer:',
        '    provider: claude-code',
        '    model: claude-opus-4-6',
        '    reasoningLevel: high',
        '  qa:',
        '    provider: claude-code',
        '    model: claude-sonnet-4-6',
        '    reasoningLevel: medium',
      ].join('\n'),
    );
    await expect(
      readWorktreeCrewRoleTarget(claudeReviewerAndQaDir, 'reviewer', 'agy'),
    ).resolves.toEqual({
      target: 'claude/claude-opus-4-6',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(claudeReviewerAndQaDir, 'qa', 'agy')).resolves.toEqual({
      target: 'claude/claude-sonnet-4-6',
      effort: 'medium',
    });

    const reviewerEffortOverrideDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: xhigh',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: medium',
      ].join('\n'),
    );
    await expect(
      readWorktreeCrewRoleTarget(reviewerEffortOverrideDir, 'reviewer', 'agy'),
    ).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'medium',
    });

    const reviewerWorkerEffortFallbackDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: xhigh',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
      ].join('\n'),
    );
    await expect(
      readWorktreeCrewRoleTarget(reviewerWorkerEffortFallbackDir, 'reviewer', 'agy'),
    ).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'xhigh',
    });

    const reviewerFallbackToQaDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: acp-antigravity',
        '    model: gemini-4-neon',
        '    reasoningLevel: low',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: max',
        '  qa:',
        '    provider: claude-code',
        '    model: claude-sonnet-4-6',
        '    reasoningLevel: medium',
      ].join('\n'),
    );
    await expect(
      readWorktreeCrewRoleTarget(reviewerFallbackToQaDir, 'reviewer', 'agy'),
    ).resolves.toEqual({
      target: 'claude/claude-sonnet-4-6',
      effort: 'max',
    });
  });

  it('never routes qa or reviewer to agy, dispatches qa with workspace_write/agent (reviewer readonly/ask), and isolates threads across roles', async () => {
    const fallbackToReviewerDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: high',
        '  reviewer:',
        '    provider: claude-code',
        '    model: claude-opus-4-6',
        '    reasoningLevel: max',
        '  qa:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: high',
      ].join('\n'),
    );
    await expect(readWorktreeCrewRoleTarget(fallbackToReviewerDir, 'qa', 'agy')).resolves.toEqual({
      target: 'claude/claude-opus-4-6',
      effort: 'max',
    });

    const fallbackToWorkerDir = writeCrewYaml(
      [
        'roles:',
        '  worker:',
        '    provider: pi',
        '    model: openai-codex/gpt-6.3-astra',
        '    reasoningLevel: high',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: high',
        '  qa:',
        '    provider: acp-antigravity',
        '    model: gemini-4-neon',
        '    reasoningLevel: medium',
      ].join('\n'),
    );
    await expect(readWorktreeCrewRoleTarget(fallbackToWorkerDir, 'qa', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
    await expect(
      readWorktreeCrewRoleTarget(fallbackToWorkerDir, 'reviewer', 'agy'),
    ).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });

    const allAgyDir = writeCrewYaml(
      [
        'roles:',
        '  planner:',
        '    provider: acp-antigravity',
        '    model: gemini-4-neon',
        '    reasoningLevel: high',
        '  worker:',
        '    provider: acp-antigravity',
        '    model: gemini-4-neon',
        '    reasoningLevel: medium',
        '  reviewer:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: high',
        '  qa:',
        '    provider: acp-antigravity',
        '    model: gemini-4-carbon',
        '    reasoningLevel: high',
      ].join('\n'),
    );
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'planner', 'agy')).resolves.toEqual({
      target: 'agy/gemini-4-neon',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'reviewer')).resolves.toEqual({
      target: 'codex',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'reviewer', 'agy')).resolves.toEqual({
      target: 'codex',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'reviewer', 'codex')).resolves.toEqual({
      target: 'codex',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'reviewer', 'claude')).resolves.toEqual({
      target: 'claude',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'qa')).resolves.toEqual({
      target: 'codex',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'qa', 'agy')).resolves.toEqual({
      target: 'codex',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'qa', 'codex')).resolves.toEqual({
      target: 'codex',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(allAgyDir, 'qa', 'claude')).resolves.toEqual({
      target: 'claude',
      effort: 'high',
    });
    expect(parseTarget('codex', 'agy')).toEqual({ harness: 'codex', model: null });

    const seen: ClaudexorResolvedTurnTarget[] = [];
    const seenThreads: Array<Record<string, unknown>> = [];
    const seenTurns: Array<Record<string, unknown>> = [];
    let threadSeq = 0;
    const driver = new ClaudexorDriver({
      daemonUrl: 'http://127.0.0.1:47321',
      harness: 'agy',
      model: 'agy/gemini-4-carbon',
      readCrewYaml: true,
      pollIntervalMs: 1,
      onTurnTarget: (resolved) => seen.push(resolved),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/v2/threads') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          seenThreads.push(body);
          threadSeq += 1;
          return Response.json({ thread: { id: `thr_${threadSeq}` } });
        }
        const turnMatch = /^\/v2\/threads\/(thr_\d+)\/turns$/.exec(url.pathname);
        if (turnMatch) {
          seenTurns.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return Response.json({ runId: `run_${turnMatch[1]}` });
        }
        if (url.pathname === '/v2/runs/run_thr_1') {
          return Response.json({
            status: 'completed',
            output: {
              verdict: 'QA_PASS',
              criteriaChecks: [],
              commandEvidence: [{ command: 'npm test', exitCode: 0, summary: 'all green' }],
              findings: [],
            },
          });
        }
        if (url.pathname === '/v2/runs/run_thr_2') {
          return Response.json({
            status: 'completed',
            output: { decision: 'SHIP', feedback: 'looks good', findings: [] },
          });
        }
        if (url.pathname === '/v2/runs/run_thr_3') {
          return Response.json({
            status: 'completed',
            output: { outcome: 'completed', summary: 'done' },
          });
        }
        throw new Error(`Unexpected URL ${url.pathname}`);
      },
    });
    const qaResult = await driver.executeTurn({
      cwd: allAgyDir,
      prompt: 'Run QA checks',
      role: 'qa',
    });
    expect(qaResult.kind).toBe('completed');
    expect(qaResult.sessionId).toBe('thr_1');

    const reviewerResult = await driver.executeTurn({
      cwd: allAgyDir,
      prompt: 'Review task diff',
      role: 'reviewer',
    });
    expect(reviewerResult.kind).toBe('completed');
    expect(reviewerResult.sessionId).toBe('thr_2');

    // A worker turn on codex with resumeSessionId pointing to the QA thread must NOT reuse thr_1.
    const workerResult = await driver.executeTurn({
      cwd: allAgyDir,
      prompt: 'Implement fix',
      role: 'worker',
      model: 'codex',
      resumeSessionId: 'thr_1',
    });
    expect(workerResult.kind).toBe('completed');
    expect(workerResult.sessionId).toBe('thr_3');

    expect(seen).toEqual([
      {
        role: 'qa',
        harness: 'codex',
        model: null,
        effort: 'high',
        source: 'crew_yaml',
      },
      {
        role: 'reviewer',
        harness: 'codex',
        model: null,
        effort: 'high',
        source: 'crew_yaml',
      },
      {
        role: 'worker',
        harness: 'codex',
        model: null,
        effort: null,
        source: 'turn',
      },
    ]);
    expect(seenThreads).toMatchObject([
      {
        mode: 'agent',
        access: 'workspace_write',
        primaryHarness: 'codex',
        eligibleHarnesses: ['codex'],
      },
      {
        mode: 'ask',
        access: 'readonly',
        primaryHarness: 'codex',
        eligibleHarnesses: ['codex'],
      },
      {
        mode: 'agent',
        access: 'workspace_write',
        primaryHarness: 'codex',
        eligibleHarnesses: ['codex'],
      },
    ]);
    expect(seenTurns).toEqual([
      {
        prompt: 'Run QA checks',
        mode: 'agent',
        primaryHarness: 'codex',
        effort: 'high',
      },
      {
        prompt: 'Review task diff',
        mode: 'ask',
        primaryHarness: 'codex',
        effort: 'high',
      },
      {
        prompt: 'Implement fix',
        mode: 'agent',
        primaryHarness: 'codex',
      },
    ]);
  });

  it('includes pre-delivery PR-summary/PR-creation guidance in SharedRunner QA prompt', async () => {
    const root = await realpath(writeCrewYaml('roles: {}\n'));
    const config: RunnerConfiguration = {
      coordinatorUrl: 'https://coordinator.invalid',
      credentialFile: join(root, 'credential'),
      scopeId: 'scope-1',
      hostId: 'host-1',
      agentId: 'agent-1',
      maxConcurrent: 1,
      capabilities: [],
      artifactOrigins: [],
      workspaces: [{ id: 'workspace-1', root, repositoryId: '20', isolation: 'isolated' }],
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
    };
    const stubDriver: ProviderDriver = {
      id: 'codex',
      detect: async () => process.execPath,
      executeTurn: async () => {
        throw new Error('not executed');
      },
      classifyQuotaError: () => null,
    };
    const runner = new SharedRunner(config, {
      turnkey: {
        driver: stubDriver,
        postboxHome: join(root, 'pool'),
        repoScope: 'egv/fleetos',
        remoteUrl: join(root, 'remote.git'),
        loadCharter: async () => null,
        publishArtifacts: async () => {
          throw new Error('not published');
        },
      },
    });
    const internal = runner as unknown as {
      turnkeyPrompt: (job: Record<string, unknown>, slot: WorktreeSlot) => string;
    };
    const slot: WorktreeSlot = {
      tenantId: 'scope-1',
      runId: 'run-1',
      taskId: 'qa',
      attempt: 0,
      leaseId: 'slot-1',
      path: root,
      repositoryPath: root,
      role: 'reviewer',
      branch: 'fixture',
      baseSha: 'a'.repeat(40),
      reviewedSha: 'b'.repeat(40),
    };
    const prompt = internal.turnkeyPrompt(
      {
        assignment: {
          assignmentId: 'asgn-qa',
          kind: 'qa',
          runId: 'run-1',
          context: 'Fix bug and record MCP impact statement in the PR summary.',
          requiredChecks: ['test'],
          artifacts: [],
        },
      },
      slot,
    );
    expect(prompt).toContain(
      'Postbox runs QA on the integrated commit before opening the delivery pull request; PR-creation or PR-summary/PR-body metadata notes in the issue brief are handled automatically by the delivery stage after QA_PASS and must not fail QA because no GitHub pull request exists yet (do not create or edit commits or pull requests during QA, and do not leave untracked non-ignored files in the worktree).',
    );
  });
});
