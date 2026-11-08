import { describe, it, expect } from 'vitest';
import { buildRoleBrief } from '../../src/services/role-briefs';
import { BUILTIN_ROLE_PRESETS } from '../../src/services/role-presets';

function presetPrompt(key: string): string {
  const preset = BUILTIN_ROLE_PRESETS.find((p) => p.key === key);
  if (!preset) throw new Error(`missing preset: ${key}`);
  return preset.prompt;
}

describe('role briefs (003/006)', () => {
  const base = { crewRunId: 'run1', workingContextPath: '/w', brief: 'do the thing' };

  it('planner is told to submit a plan and not implement', () => {
    const t = buildRoleBrief({ ...base, prompt: presetPrompt('planner') });
    expect(t).toContain('PLANNER');
    expect(t).toContain('crew_submit_plan');
    expect(t).toMatch(/do NOT implement/i);
    expect(t).toContain('do the thing');
    expect(t).toContain('/w');
    // The {roleRoster} placeholder resolves to '' when no roster is supplied.
    expect(t).not.toContain('{roleRoster}');
  });

  it('worker is told to claim, reserve, run checks, report', () => {
    const t = buildRoleBrief({ ...base, prompt: presetPrompt('worker') });
    expect(t).toContain('WORKER');
    for (const tool of [
      'crew_claim_task',
      'crew_reserve',
      'crew_report_outcome',
      'crew_heartbeat',
    ]) {
      expect(t).toContain(tool);
    }
    expect(t).toMatch(/checks/i);
  });

  it('reviewer is told to review completed work with a decision', () => {
    const t = buildRoleBrief({ ...base, prompt: presetPrompt('reviewer') });
    expect(t).toContain('REVIEWER');
    expect(t).toContain('crew_submit_review');
    expect(t).toContain('SHIP');
    expect(t).toMatch(/not review your own work/i);
  });

  it('interpolates all run placeholders and leaves none behind', () => {
    const t = buildRoleBrief({ ...base, prompt: presetPrompt('worker') });
    expect(t).toContain('run1');
    expect(t).not.toMatch(/\{(crewRunId|workingContextPath|brief|roleRoster)\}/);
  });

  it('injects the planner roleRoster block when supplied', () => {
    const t = buildRoleBrief({
      ...base,
      prompt: presetPrompt('planner'),
      roleRoster: '\n\nAvailable roles:\n- security-reviewer: audits',
    });
    expect(t).toContain('security-reviewer: audits');
  });
});
