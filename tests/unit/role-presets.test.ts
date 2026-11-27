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
      expect(rendered).toContain(
        'Coordinate only through the Postbox crew tools available to your role.',
      );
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

describe('calibrated review and escalation instructions', () => {
  it('defines verdict severities, anti-bloat correction, and A-Round scope', () => {
    const reviewer = promptFor('reviewer');
    expect(reviewer).toMatch(/P1\b[^\n]*data loss[^\n]*security/);
    expect(reviewer).toMatch(/P2\b[^\n]*missing spec requirement[^\n]*unrequested scope/);
    expect(reviewer).toMatch(/name the code to delete or simplify/i);
    expect(reviewer).toMatch(/P3\b[^\n]*style[^\n]*non-blocking/);
    expect(reviewer).toMatch(/SHIP\b[^\n]*no P1 or blocking P2/);
    expect(reviewer).toMatch(/NEEDS_WORK and MAJOR_RETHINK require a blocking finding/);
    expect(reviewer).toMatch(/A-Round[^\n]*stepbackBaseSha/);
    expect(reviewer).toMatch(/inDiff[^\n]*security[^\n]*data_loss[^\n]*auth/);
  });

  it('directs reviewers to respect recorded decisions and independently judge red flags', () => {
    const reviewer = promptFor('reviewer');
    expect(reviewer).toMatch(/Class B choices and Class C owner rulings[^\n]*spec[^\n]*P1\/P2/);
    expect(reviewer).toMatch(/automatically attached as non-blocking P3/);
    expect(reviewer).toMatch(/P1 or P2[^\n]*RED FLAG[^\n]*test weakening[^\n]*secret leakage/);
  });

  it('includes all five Step-Back steps and the bounded proposal options', () => {
    const planner = promptFor('planner');
    expect(planner).toMatch(/1\. Read every attempt and its findings/);
    expect(planner).toMatch(/2\. Separate symptom patches/);
    expect(planner).toMatch(/3\. Identify the single design choice/);
    expect(planner).toMatch(/4\. Check Class A boundaries and any Class C decision/);
    expect(planner).toMatch(/5\. Call crew_recover_review with diagnosis, proposal/);
    expect(planner).toMatch(/simplify[^\n]*split[^\n]*escalate/);
    expect(planner).toContain('splitTasks');
    expect(planner).toMatch(/legacy.*action: 'retry'/i);
  });

  it('explains all decision classes and gives workers the ledger and escalation shapes', () => {
    for (const role of ['planner', 'worker', 'reviewer']) {
      const prompt = promptFor(role);
      expect(prompt).toMatch(/Class A decisions set the upfront spec/);
      expect(prompt).toMatch(/Class B decisions are tactical/);
      expect(prompt).toMatch(/Class C decisions arise from a spec contradiction/);
    }
    const worker = promptFor('worker');
    expect(worker).toMatch(/crew_report_outcome[^\n]*decisions: \[\{ what, why, alternative \}\]/);
    expect(worker).toMatch(/postbox_crew_input_ask[^\n]*owner_decision[^\n]*Class C/);
    expect(worker).toMatch(/escalationClass: 'C'[^\n]*reasonCategory/);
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
