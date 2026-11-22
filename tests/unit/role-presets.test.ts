import { describe, it, expect } from 'vitest';
import { buildRoleBrief } from '../../src/services/role-briefs';
import { BUILTIN_ROLE_PRESETS } from '../../src/services/role-presets';

const promptFor = (key: string): string => {
  const preset = BUILTIN_ROLE_PRESETS.find((p) => p.key === key);
  if (!preset) throw new Error(`missing preset: ${key}`);
  return preset.prompt;
};

describe('current built-in orchestration instructions', () => {
  it.each(['planner', 'worker', 'reviewer'])(
    '%s preserves run context and reservation requirements',
    (key) => {
      const rendered = buildRoleBrief({
        prompt: promptFor(key),
        crewRunId: 'run-xyz',
        workingContextPath: '/repo/path',
        brief: 'Build the thing',
      });
      expect(rendered).toContain('run-xyz');
      expect(rendered).toContain('/repo/path');
      expect(rendered).toContain('Build the thing');
      expect(rendered).toContain('never edit a file you have not reserved');
      expect(rendered).not.toMatch(/\{(?:crewRunId|workingContextPath|brief|roleRoster)\}/);
    },
  );
  it('keeps planning independent work and gives the planner a bounded recovery action', () => {
    expect(promptFor('planner')).toContain('Express independent work as independent tasks');
    expect(promptFor('planner')).toContain('crew_recover_review');
    expect(promptFor('planner')).toContain('escalate');
    expect(promptFor('planner')).toContain('Do NOT implement anything');
  });
  it('requires actual feedback correction and current-attempt results', () => {
    expect(promptFor('worker')).toContain('reviewFeedback');
    expect(promptFor('worker')).toContain('expectedAttempt');
    expect(promptFor('reviewer')).toContain('expectedAttempt');
    expect(promptFor('reviewer')).toContain('not review your own work');
  });
});

describe('built-in role presets carry default tags (007 FR-001)', () => {
  const tagsFor = (key: string): string[] => {
    const preset = BUILTIN_ROLE_PRESETS.find((p) => p.key === key);
    if (!preset) throw new Error(`missing preset: ${key}`);
    return preset.tags;
  };

  it.each<[string, string[]]>([
    ['planner', []],
    ['worker', ['implementation']],
    ['reviewer', ['review']],
  ])('%s preset has tags %j', (key, expected) => {
    expect(tagsFor(key)).toEqual(expected);
  });
});
