import { describe, it, expect } from 'vitest';
import { buildRoleBrief } from '../../src/services/role-briefs';

describe('role briefs (003)', () => {
  const base = { crewRunId: 'run1', workingContextPath: '/w', brief: 'do the thing' };

  it('planner is told to submit a plan and not implement', () => {
    const t = buildRoleBrief({ ...base, role: 'planner' });
    expect(t).toContain('PLANNER');
    expect(t).toContain('crew_submit_plan');
    expect(t).toMatch(/do NOT implement/i);
    expect(t).toContain('do the thing');
    expect(t).toContain('/w');
  });

  it('worker is told to claim, reserve, run checks, report', () => {
    const t = buildRoleBrief({ ...base, role: 'worker' });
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
    const t = buildRoleBrief({ ...base, role: 'reviewer' });
    expect(t).toContain('REVIEWER');
    expect(t).toContain('crew_submit_review');
    expect(t).toContain('SHIP');
    expect(t).toMatch(/not review your own work/i);
  });
});
