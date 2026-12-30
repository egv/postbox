import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  it('validates egv/postbox .postbox/crew.yaml and routes reviewer to agy while routing qa to codex worker target', async () => {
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
      target: 'agy/gemini-4-carbon',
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

  it('resolves egv/fleetos crew.yaml (planner agy, worker codex, reviewer agy, no roles.qa) with reviewer on agy and qa on codex', async () => {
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

    await expect(readWorktreeCrewRoleTarget(dir, 'reviewer', 'agy')).resolves.toEqual({
      target: 'agy/gemini-4-carbon',
      effort: 'high',
    });
    await expect(readWorktreeCrewRoleTarget(dir, 'qa', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'high',
    });
  });

  it('uses explicit roles.qa when it targets codex or claude', async () => {
    const codexQaDir = writeCrewYaml(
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
        '    provider: codex',
        '    model: gpt-6.3-astra',
        '    reasoningLevel: xhigh',
      ].join('\n'),
    );
    await expect(readWorktreeCrewRoleTarget(codexQaDir, 'qa', 'agy')).resolves.toEqual({
      target: 'codex/gpt-6.3-astra',
      effort: 'xhigh',
    });

    const claudeQaDir = writeCrewYaml(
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
        '    provider: claude-code',
        '    model: claude-sonnet-4-6',
        '    reasoningLevel: medium',
      ].join('\n'),
    );
    await expect(readWorktreeCrewRoleTarget(claudeQaDir, 'qa', 'agy')).resolves.toEqual({
      target: 'claude/claude-sonnet-4-6',
      effort: 'medium',
    });
  });

  it('never routes qa to agy even when roles.qa targets agy, falling back to reviewer, worker, or codex/claude default', async () => {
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
    const seenTurns: Array<Record<string, unknown>> = [];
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
          return Response.json({ thread: { id: 'thr_qa_1' } });
        }
        if (url.pathname === '/v2/threads/thr_qa_1/turns') {
          seenTurns.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return Response.json({ runId: 'run_qa_1' });
        }
        if (url.pathname === '/v2/runs/run_qa_1') {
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
        throw new Error(`Unexpected URL ${url.pathname}`);
      },
    });
    const result = await driver.executeTurn({
      cwd: allAgyDir,
      prompt: 'Run QA checks',
      role: 'qa',
    });
    expect(result.kind).toBe('completed');
    expect(seen).toEqual([
      {
        role: 'qa',
        harness: 'codex',
        model: null,
        effort: 'high',
        source: 'crew_yaml',
      },
    ]);
    expect(seenTurns).toEqual([
      {
        prompt: 'Run QA checks',
        mode: 'ask',
        primaryHarness: 'codex',
        effort: 'high',
      },
    ]);
  });
});
