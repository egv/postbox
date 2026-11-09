import { describe, it, expect } from 'vitest';
import { buildRoleBrief } from '../../src/services/role-briefs';
import { BUILTIN_ROLE_PRESETS } from '../../src/services/role-presets';
import type { CrewRole } from '../../src/domain/types';

/**
 * The pre-006 `buildRoleBrief` output, transcribed verbatim from the hard-coded
 * briefs that shipped before roles became configurable. The built-in presets +
 * the new template interpolation must reproduce this byte-for-byte, so existing
 * behavior is unchanged until an operator edits a preset (006 acceptance).
 */
function legacyBrief(
  role: CrewRole,
  p: { crewRunId: string; workingContextPath: string; brief: string },
): string {
  const common =
    `You are part of a Postbox crew (run ${p.crewRunId}) working in ${p.workingContextPath}. ` +
    `Coordinate ONLY through the Postbox crew tools (crew_status, crew_claim_task, ` +
    `crew_report_outcome, crew_submit_plan, crew_submit_review, crew_reserve, crew_release, ` +
    `crew_heartbeat); they already know which run and member you are. Stay strictly inside ` +
    `${p.workingContextPath} and never edit a file you have not reserved.\n\n` +
    `SPEC-DRIVEN WORKFLOW: If the working repo has a specs/ directory, the brief usually names a ` +
    `feature by its spec key (e.g. "005-crew-console-ux"). Before doing anything, read that ` +
    `feature's specs/<key>/spec.md (and plan.md / tasks.md if present) and treat its functional ` +
    `requirements (FR-00x) and acceptance criteria as the source of truth. Honor the repo's ` +
    `CLAUDE.md / constitution (e.g. Go: no interface{}, no time.Sleep; keep it simple; delete old ` +
    `code rather than versioning it). Do NOT commit, branch, or open PRs — leave your work in the ` +
    `working checkout for the operator to review.\n\nProject brief: ${p.brief}\n\n`;

  if (role === 'planner') {
    return (
      common +
      `YOUR ROLE: PLANNER (coordinator). First READ the relevant specs/<key>/spec.md and derive the ` +
      `work from its FR items. Then break it into a minimal, correct set of tasks with dependencies ` +
      `and submit them with crew_submit_plan (tasks: [{ id, description, dependsOn? }] — ids are ` +
      `short strings like "engine-title" or "ui-runlist", dependsOn lists other ids). Make each task ` +
      `description reference the FR(s) it satisfies and name the files to touch. Keep tasks small and ` +
      `independently reviewable; put UI and engine work in separate tasks when possible. Express ` +
      `independent work as independent tasks — only add dependsOn for a genuine ordering constraint — ` +
      `so the engine can fan the work out across parallel workers. Do NOT implement anything. After ` +
      `submitting, call crew_status to confirm, then stop.`
    );
  }
  if (role === 'worker') {
    return (
      common +
      `YOUR ROLE: WORKER. Loop: call crew_claim_task. If you receive a task, reserve the files ` +
      `you will edit with crew_reserve, implement it per the referenced spec FRs by editing files in ` +
      `${p.workingContextPath}, matching the surrounding code's style and the repo's conventions. ` +
      `Then RUN THE PROJECT'S CHECKS before reporting: for the engine use \`npm run build\` ` +
      `(typecheck), \`npm test\`, and \`npm run lint\`; for the bb-plugin-postbox package run its ` +
      `\`npx tsc --noEmit\`. Call crew_report_outcome with outcome "completed" only if the change is ` +
      `done and the checks pass, otherwise "failed" with a short note on what blocked you. Call ` +
      `crew_heartbeat occasionally. When crew_claim_task returns no task, stop.`
    );
  }
  return (
    common +
    `YOUR ROLE: REVIEWER. Loop: call crew_status and find tasks in state "completed" awaiting ` +
    `review. For each, inspect the diff AGAINST the spec's FRs/acceptance criteria and re-run the ` +
    `relevant checks (build/tests/lint), then call crew_submit_review with a decision — SHIP (meets ` +
    `the spec and checks pass), NEEDS_WORK (fixable gaps vs the spec), or MAJOR_RETHINK (wrong ` +
    `approach) — and specific, spec-referenced feedback. You may not review your own work. Continue ` +
    `until the run is done or stopped.`
  );
}

const promptFor = (key: string): string => {
  const preset = BUILTIN_ROLE_PRESETS.find((p) => p.key === key);
  if (!preset) throw new Error(`missing preset: ${key}`);
  return preset.prompt;
};

describe('built-in role presets are byte-equal to pre-006 briefs (006 acceptance)', () => {
  const p = { crewRunId: 'run-xyz', workingContextPath: '/repo/path', brief: 'Build the thing' };

  it.each<[CrewRole, string]>([
    ['planner', 'planner'],
    ['worker', 'worker'],
    ['reviewer', 'reviewer'],
  ])('%s preset interpolates to the legacy brief', (role, key) => {
    // The planner carries a {roleRoster} placeholder; with no roster it resolves
    // to '' and must equal the legacy (roster-free) output.
    const got = buildRoleBrief({ prompt: promptFor(key), roleRoster: '', ...p });
    expect(got).toBe(legacyBrief(role, p));
  });
});

describe('planner preset nudges independent tasks (009 FR-008)', () => {
  it('tells the planner to express independent work as independent tasks', () => {
    expect(promptFor('planner')).toContain('Express independent work as independent tasks');
    expect(promptFor('planner')).toContain('fan the work out across parallel workers');
  });

  it('leaves the worker and reviewer presets byte-equal to the legacy briefs', () => {
    const p = { crewRunId: 'run-xyz', workingContextPath: '/repo/path', brief: 'Build the thing' };
    expect(buildRoleBrief({ prompt: promptFor('worker'), roleRoster: '', ...p })).toBe(
      legacyBrief('worker', p),
    );
    expect(buildRoleBrief({ prompt: promptFor('reviewer'), roleRoster: '', ...p })).toBe(
      legacyBrief('reviewer', p),
    );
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
