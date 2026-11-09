import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeHarness, type TestHarness } from '../helpers';
import { DEFAULT_TENANT, type Caller } from '../../src/domain/types';

let h: TestHarness;
const repos: string[] = [];
afterEach(async () => {
  await h?.app.close();
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

const op: Caller = { tenantId: DEFAULT_TENANT, actorId: 'operator' };
const caller = (actorId: string): Caller => ({ tenantId: DEFAULT_TENANT, actorId });

/** A fresh canonical tmp repo; when `body` is given, seed `.postbox/crew.yaml`. */
function tmpRepo(body?: string): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), `postbox-run-${randomUUID()}-`)));
  repos.push(repo);
  if (body !== undefined) {
    mkdirSync(join(repo, '.postbox'), { recursive: true });
    writeFileSync(join(repo, '.postbox', 'crew.yaml'), body, 'utf8');
  }
  return repo;
}

function liveWorkers(runId: string): number {
  return h.services.store
    .listCrewMembers(runId)
    .filter((m) => m.role === 'worker' && (m.state === 'spawning' || m.state === 'active')).length;
}

function plannerId(runId: string): string {
  return h.services.store.listCrewMembers(runId).find((m) => m.role === 'planner')!.id;
}

function independentTasks(
  n: number,
): Array<{ id: string; description: string; dependsOn: string[] }> {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${i}`,
    description: `task ${i}`,
    dependsOn: [],
  }));
}

describe('in-repo crew config drives a run (010 FR-001/FR-005)', () => {
  it('resolves worker cap + custom worker model + a custom role from .postbox/crew.yaml', async () => {
    h = await makeHarness();
    const repo = tmpRepo(
      [
        'maxParallelWorkers: 6',
        'roles:',
        '  worker:',
        '    model: claude-sonnet-4-6',
        '  security-reviewer:',
        '    kind: reviewer',
        '    description: Reviews diffs for security issues',
        '    model: claude-opus-4-8',
        '    tags: [security, review]',
      ].join('\n'),
    );
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: repo, isolation: 'shared' },
      config: { mode: 'autonomous', reviewIterationCap: 3 },
    });
    // The file's maxParallelWorkers becomes the run cap (no start override).
    expect(run.config.workerConcurrency).toBe(6);
    // The merged roster is carried on the run so orchestration never re-reads it.
    expect(run.config.roles?.find((r) => r.key === 'worker')?.model).toBe('claude-sonnet-4-6');

    await h.services.crew.submitPlan(caller(plannerId(run.id)), run.id, independentTasks(2));

    // The custom reviewer role from the file is spawned as its own member.
    const customReviewers = h.services.store
      .listCrewMembers(run.id)
      .filter((m) => m.role === 'security-reviewer');
    expect(customReviewers.length).toBe(1);
    // Workers spawn with the file's pinned worker model, not the global default.
    const workerSpawn = h.spawner.requests.find((r) => r.role === 'worker');
    expect(workerSpawn?.model).toBe('claude-sonnet-4-6');
    // The custom reviewer spawns with its own pinned model.
    const reviewerSpawn = h.spawner.requests.find((r) => r.role === 'security-reviewer');
    expect(reviewerSpawn?.model).toBe('claude-opus-4-8');
  });

  it('a repo with no .postbox/crew.yaml behaves exactly as today (default cap, global roster)', async () => {
    h = await makeHarness();
    const repo = tmpRepo(); // no file written
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: repo, isolation: 'shared' },
      config: { mode: 'autonomous', reviewIterationCap: 3 },
    });
    // Default cap 4 (POSTBOX_PROJECT_MAX_WORKERS), and the run's roster is the
    // global roster byte-for-byte.
    expect(run.config.workerConcurrency).toBe(4);
    expect(run.config.roles).toEqual(h.services.crewRoles.list(DEFAULT_TENANT));
    await h.services.crew.submitPlan(caller(plannerId(run.id)), run.id, independentTasks(10));
    expect(liveWorkers(run.id)).toBe(4);
    // No custom roles → no non-built-in members.
    const custom = h.services.store
      .listCrewMembers(run.id)
      .filter((m) => !['planner', 'worker', 'reviewer'].includes(m.role));
    expect(custom.length).toBe(0);
  });

  it('an explicit start-request workerConcurrency beats the file maxParallelWorkers', async () => {
    h = await makeHarness();
    const repo = tmpRepo('maxParallelWorkers: 2\n');
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: repo, isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 5, reviewIterationCap: 3 },
    });
    expect(run.config.workerConcurrency).toBe(5);
    await h.services.crew.submitPlan(caller(plannerId(run.id)), run.id, independentTasks(8));
    expect(liveWorkers(run.id)).toBe(5);
  });

  it('malformed YAML falls back to global, records a warning, and never fails the run', async () => {
    h = await makeHarness();
    const repo = tmpRepo('roles: [this: is, : broken');
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: repo, isolation: 'shared' },
      config: { mode: 'autonomous', reviewIterationCap: 3 },
    });
    // The run still started on global config (default cap, global roster).
    expect(run.state).toBe('planning');
    expect(run.config.workerConcurrency).toBe(4);
    expect(run.config.roles).toEqual(h.services.crewRoles.list(DEFAULT_TENANT));
    // A system warning entry names the ignored file on the timeline.
    const warnings = h.services.crew
      .listActivity(op, run.id)
      .filter((e) => e.kind === 'guidance' && e.role === 'system');
    expect(warnings.length).toBe(1);
    expect(warnings[0]?.summary).toContain('crew.yaml');
    // The run is still fully runnable — the planner joined and a plan executes.
    await h.services.crew.submitPlan(caller(plannerId(run.id)), run.id, independentTasks(1));
    expect(h.services.crew.getRunDetail(op, run.id).run.state).toBe('executing');
  });

  it('an invalid (but well-formed) config also falls back with a warning', async () => {
    h = await makeHarness();
    // A built-in role may not change kind — a validation error, not a parse error.
    const repo = tmpRepo('roles:\n  worker:\n    kind: reviewer\n');
    const run = await h.services.crew.start(op, {
      brief: 'x',
      workingContext: { repoPath: repo, isolation: 'shared' },
      config: { mode: 'autonomous', reviewIterationCap: 3 },
    });
    expect(run.state).toBe('planning');
    expect(run.config.roles).toEqual(h.services.crewRoles.list(DEFAULT_TENANT));
    const warnings = h.services.crew
      .listActivity(op, run.id)
      .filter((e) => e.kind === 'guidance' && e.role === 'system');
    expect(warnings.length).toBe(1);
  });
});
