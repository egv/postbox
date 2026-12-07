import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/config';
import { FakeClock } from '../src/domain/clock';
import { DEFAULT_TENANT, type Caller, type RoleDefinition } from '../src/domain/types';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { buildServices } from '../src/services/container';
import { CrewRolesService } from '../src/services/crew-roles';
import { BUILTIN_ROLE_PRESETS } from '../src/services/role-presets';
import { FakeSpawner } from '../src/services/spawner';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { FakeThreadResolver } from '../src/services/thread-resolver';
import { FakeWaker } from './helpers';

const operator: Caller = { tenantId: 'default', actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: 'default', actorId });
const cleanup: Array<() => void | Promise<unknown>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function makeHarness(
  backend: 'memory' | 'sqlite',
  mode: 'autonomous' | 'single_wave' = 'autonomous',
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'postbox-triage-051-')));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = backend === 'memory' ? new MemoryStore() : new SqliteStore(join(root, 'test.db'));
  cleanup.push(() => store.close());
  const clock = new FakeClock();
  const waker = new FakeWaker();
  const spawner = new FakeSpawner();
  const services = buildServices(
    loadConfig({ AUTH_MODE: 'local' }),
    store,
    clock,
    spawner,
    waker,
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  const run = await services.crew.start(operator, {
    brief: 'Implement feature 051 with bounded coordinator execution triage',
    workingContext: { repoPath: root, isolation: 'shared' },
    config: { mode, workerConcurrency: 1, reviewIterationCap: 2 },
  });
  const liveMember = (role: string) =>
    store
      .listCrewMembers(run.id)
      .find((m) => m.role === role && ['active', 'spawning'].includes(m.state));
  return { root, store, clock, waker, spawner, services, run, liveMember };
}

describe('051 FR-001..FR-003: coordinator Step-Back triage for first-time execution_failure', () => {
  it.each(['memory', 'sqlite'] as const)(
    'routes first-time execution_failure to planner Step-Back, retries with full first review, and caps a second failure (%s)',
    async (backend) => {
      const h = await makeHarness(backend);
      await h.services.crew.submitPlan(caller(h.liveMember('planner')!.id), h.run.id, [
        { id: 'core', description: 'Implement core module' },
      ]);

      const worker1 = h.liveMember('worker')!.id;
      const claim1 = h.services.crew.claimTask(caller(worker1), h.run.id)!;
      expect(claim1.attempt).toBe(0);

      await h.services.crew.reportOutcome(caller(worker1), h.run.id, claim1.id, 'failed', {
        kind: 'execution_failure',
        reason: 'Full test suite timed out in unrelated runner suite under concurrent load',
        references: ['AGENTS.md', 'tests/runner.test.ts'],
        evidence: ['vitest timeout after 30000ms'],
      });

      const afterFail = h.services.crew.getRunDetail(operator, h.run.id);
      // Run stays executing while coordinator triage is pending; 020 request record remains visible.
      expect(afterFail.run.state).toBe('executing');
      expect(afterFail.requests[0]?.result.status).toBe('needs_decision');
      expect(afterFail.reviewRecoveries).toHaveLength(1);
      const recovery = afterFail.reviewRecoveries[0]!;
      expect(recovery.status).toBe('pending');
      expect(recovery.feedback).toContain('Full test suite timed out');
      expect(recovery.feedback).toContain('AGENTS.md');
      expect(recovery.feedback).toContain('vitest timeout after 30000ms');

      const planner = h.liveMember('planner');
      expect(planner).toBeDefined();

      // Coordinator simplifies with targeted test guidance
      await h.services.crew.recoverReview(caller(planner!.id), h.run.id, claim1.id, {
        key: 'recover-exec-1',
        expectedRevision: afterFail.revision,
        reviewId: recovery.reviewId,
        proposal: 'simplify',
        diagnosis:
          'Worker ran full-repo npm test under multi-crew load instead of targeted charter checks',
        guidance:
          'Run npm run lint && npm run typecheck && npx vitest run tests/coordinator-execution-triage-051.test.ts',
      });

      const afterRecover = h.services.crew.getRunDetail(operator, h.run.id);
      expect(afterRecover.run.state).toBe('executing');
      expect(afterRecover.requests[0]?.result.status).toBe('applied');
      expect(afterRecover.reviewRecoveries[0]?.status).toBe('retried');

      const worker2 = h.liveMember('worker')!.id;
      const claim2 = h.services.crew.claimTask(caller(worker2), h.run.id)!;
      expect(claim2.attempt).toBe(1);
      expect(claim2.isStepbackRound).toBe(false);
      expect(claim2.diagnosis).toContain('targeted charter checks');
      expect(claim2.description).toContain('npx vitest run');

      // Second execution_failure after coordinator retry budget is spent -> parks in paused Needs Triage!
      await h.services.crew.reportOutcome(
        caller(worker2),
        h.run.id,
        claim2.id,
        'failed',
        {
          kind: 'execution_failure',
          reason: 'Targeted test still fails on missing native binary',
          references: ['src/services/crew.ts'],
          evidence: ['ENOENT binary'],
        },
        undefined,
        claim2.attempt,
      );

      const afterSecondFail = h.services.crew.getRunDetail(operator, h.run.id);
      expect(afterSecondFail.run.state).toBe('paused');
      expect(afterSecondFail.run.summary?.reason).toBe('needs_decision');
      expect(afterSecondFail.reviewRecoveries).toHaveLength(1);
    },
  );

  it('allows coordinator to escalate a first-time execution_failure straight to paused human triage', async () => {
    const h = await makeHarness('memory');
    await h.services.crew.submitPlan(caller(h.liveMember('planner')!.id), h.run.id, [
      { id: 'db-migration', description: 'Apply migration' },
    ]);
    const worker = h.liveMember('worker')!.id;
    const claim = h.services.crew.claimTask(caller(worker), h.run.id)!;
    await h.services.crew.reportOutcome(caller(worker), h.run.id, claim.id, 'failed', {
      kind: 'execution_failure',
      reason: 'Disk read-only filesystem error in worktree',
      references: ['/mnt/ro'],
      evidence: ['EROFS'],
    });

    const detail = h.services.crew.getRunDetail(operator, h.run.id);
    expect(detail.run.state).toBe('executing');
    const recovery = detail.reviewRecoveries[0]!;
    const planner = h.liveMember('planner')!.id;

    await h.services.crew.recoverReview(caller(planner), h.run.id, claim.id, {
      key: 'escalate-exec-1',
      expectedRevision: detail.revision,
      reviewId: recovery.reviewId,
      proposal: 'escalate',
      diagnosis: 'Host filesystem is read-only; requires operator host repair',
      guidance: 'Remount filesystem rw and retry task',
    });

    const paused = h.services.crew.getRunDetail(operator, h.run.id);
    expect(paused.reviewRecoveries[0]?.status).toBe('escalated');
    expect(paused.requests[0]?.result.status).toBe('needs_decision');
    expect(paused.run.state).toBe('paused');
    expect(paused.run.summary?.reason).toBe('needs_decision');
  });

  it('preserves immediate human pause for Class C / owner_decision blockers and single_wave runs', async () => {
    const h = await makeHarness('memory');
    await h.services.crew.submitPlan(caller(h.liveMember('planner')!.id), h.run.id, [
      { id: 'auth-boundary', description: 'Auth boundary change' },
    ]);
    const worker = h.liveMember('worker')!.id;
    const claim = h.services.crew.claimTask(caller(worker), h.run.id)!;
    await h.services.crew.reportOutcome(caller(worker), h.run.id, claim.id, 'failed', {
      kind: 'execution_failure',
      reason: 'External OAuth credentials missing',
      references: ['specs/auth.md'],
      evidence: ['401 Unauthorized'],
      escalationClass: 'C',
      reasonCategory: 'missing_external_prerequisite',
    });

    const detail = h.services.crew.getRunDetail(operator, h.run.id);
    expect(detail.reviewRecoveries).toHaveLength(0);
    expect(detail.run.state).toBe('paused');
    expect(detail.run.summary?.reason).toBe('needs_decision');

    const singleWave = await makeHarness('memory', 'single_wave');
    await singleWave.services.crew.submitPlan(
      caller(singleWave.liveMember('planner')!.id),
      singleWave.run.id,
      [{ id: 'wave-task', description: 'Single wave work' }],
    );
    const swWorker = singleWave.liveMember('worker')!.id;
    const swClaim = singleWave.services.crew.claimTask(caller(swWorker), singleWave.run.id)!;
    await singleWave.services.crew.reportOutcome(
      caller(swWorker),
      singleWave.run.id,
      swClaim.id,
      'failed',
      {
        kind: 'execution_failure',
        reason: 'Command failed',
        references: ['package.json'],
        evidence: ['exit 1'],
      },
    );
    const swDetail = singleWave.services.crew.getRunDetail(operator, singleWave.run.id);
    expect(swDetail.reviewRecoveries).toHaveLength(0);
    expect(swDetail.run.state).toBe('paused');
  });

  it('supersedes pending coordinator execution recovery if operator manually decides and retries', async () => {
    const h = await makeHarness('memory');
    await h.services.crew.submitPlan(caller(h.liveMember('planner')!.id), h.run.id, [
      { id: 'manual-override', description: 'Task' },
    ]);
    const worker = h.liveMember('worker')!.id;
    const claim = h.services.crew.claimTask(caller(worker), h.run.id)!;
    await h.services.crew.reportOutcome(caller(worker), h.run.id, claim.id, 'failed', {
      kind: 'execution_failure',
      reason: 'Flaky port bind',
      references: ['tests/http.test.ts'],
      evidence: ['EADDRINUSE'],
    });

    const before = h.services.crew.getRunDetail(operator, h.run.id);
    expect(before.reviewRecoveries[0]?.status).toBe('pending');
    const reqId = before.requests[0]!.key;

    await h.services.crew.decideChange(operator, h.run.id, reqId, {
      key: 'op-decline',
      expectedRevision: before.revision,
      decision: 'decline',
      guidance: 'Retry directly with ephemeral port',
      affectedTaskIds: [claim.id],
    });
    const mid = h.services.crew.getRunDetail(operator, h.run.id);
    expect(mid.reviewRecoveries[0]?.status).toBe('superseded');

    const retried = await h.services.crew.retryTask(
      operator,
      h.run.id,
      claim.id,
      'Retry directly with ephemeral port',
    );
    expect(retried.state).toBe('ready');
    expect(retried.attempt).toBe(1);
  });
});

describe('051 FR-004: transparent upgrade of unmodified legacy built-in role prompts', () => {
  const LEGACY_006_WORKER_PROMPT =
    `You are part of a Postbox crew (run {crewRunId}) working in {workingContextPath}. ` +
    `Coordinate ONLY through the Postbox crew tools (crew_status, crew_claim_task, ` +
    `crew_report_outcome, crew_submit_plan, crew_submit_review, crew_reserve, crew_release, ` +
    `crew_heartbeat); they already know which run and member you are. Stay strictly inside ` +
    `{workingContextPath} and never edit a file you have not reserved.\n\n` +
    `SPEC-DRIVEN WORKFLOW: If the working repo has a specs/ directory, the brief usually names a ` +
    `feature by its spec key (e.g. "005-crew-console-ux"). Before doing anything, read that ` +
    `feature's specs/<key>/spec.md (and plan.md / tasks.md if present) and treat its functional ` +
    `requirements (FR-00x) and acceptance criteria as the source of truth. Honor the repo's ` +
    `CLAUDE.md / constitution (e.g. Go: no interface{}, no time.Sleep; keep it simple; delete old ` +
    `code rather than versioning it). Do NOT commit, branch, or open PRs — leave your work in the ` +
    `working checkout for the operator to review.\n\nProject brief: {brief}\n\n` +
    `YOUR ROLE: WORKER. Loop: call crew_claim_task. If you receive a task, reserve the files ` +
    `you will edit with crew_reserve, implement it per the referenced spec FRs by editing files in ` +
    `{workingContextPath}, matching the surrounding code's style and the repo's conventions. ` +
    `Then RUN THE PROJECT'S CHECKS before reporting: for the engine use \`npm run build\` ` +
    `(typecheck), \`npm test\`, and \`npm run lint\`; for the bb-plugin-postbox package run its ` +
    `\`npx tsc --noEmit\`. Call crew_report_outcome with outcome "completed" only if the change is ` +
    `done and the checks pass, otherwise "failed" with a short note on what blocked you. Call ` +
    `crew_heartbeat occasionally. When crew_claim_task returns no task, stop.`;

  it('upgrades unmodified legacy worker prompt & description while preserving model/host/tags and custom prompts', () => {
    const store = new MemoryStore();
    const legacyWorker: RoleDefinition = {
      key: 'worker',
      label: 'Worker',
      kind: 'worker',
      description: 'Claims ready tasks, implements them against the spec, and runs npm test.',
      prompt: LEGACY_006_WORKER_PROMPT,
      model: 'gpt-6.2-sol',
      tags: ['implementation', 'custom-tag'],
      host: 'builder-2',
      provider: 'codex',
      reasoningLevel: 'xhigh',
    };
    const customPlanner: RoleDefinition = {
      key: 'planner',
      label: 'Custom Planner',
      kind: 'coordinator',
      description: 'Operator-authored planner',
      prompt: 'Custom operator planner prompt for {crewRunId} in {workingContextPath}: {brief}',
      model: 'gemini-4-carbon',
      tags: [],
    };
    store.upsertRoleDefinition(DEFAULT_TENANT, legacyWorker);
    store.upsertRoleDefinition(DEFAULT_TENANT, customPlanner);

    const roles = new CrewRolesService(store);
    const worker = roles.get(DEFAULT_TENANT, 'worker');
    const currentWorkerPreset = BUILTIN_ROLE_PRESETS.find((p) => p.key === 'worker')!;
    expect(worker.prompt).toBe(currentWorkerPreset.prompt);
    expect(worker.prompt).not.toContain('npm test');
    expect(worker.description).toBe(currentWorkerPreset.description);
    expect(worker.model).toBe('gpt-6.2-sol');
    expect(worker.host).toBe('builder-2');
    expect(worker.provider).toBe('codex');
    expect(worker.reasoningLevel).toBe('xhigh');
    expect(worker.tags).toEqual(['implementation', 'custom-tag']);

    const planner = roles.get(DEFAULT_TENANT, 'planner');
    expect(planner.prompt).toBe(customPlanner.prompt);
    expect(planner.description).toBe('Operator-authored planner');
  });
});
