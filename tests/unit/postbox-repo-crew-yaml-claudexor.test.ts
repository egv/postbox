import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { readWorktreeCrewRoleTarget } from '../../src/adapters/providers/claudexor';
import { validateCrewFileConfig } from '../../src/services/project-config';

describe('egv/postbox .postbox/crew.yaml claudexor role resolution', () => {
  it('validates .postbox/crew.yaml and resolves planner, worker, reviewer, and qa to live claudexord targets', async () => {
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
      target: 'agy/gemini-4-carbon',
      effort: 'high',
    });
  });
});
