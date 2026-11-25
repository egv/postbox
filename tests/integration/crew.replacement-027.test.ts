import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeClock } from '../../src/domain/clock';
import { loadConfig } from '../../src/config/config';
import type { CrewMember, RoleDefinition } from '../../src/domain/types';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import type { PlanTaskInput } from '../../src/services/crew';
import { FakeWaker } from '../helpers';
import { buildRoleBrief } from '../../src/services/role-briefs';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const done of cleanups.splice(0).reverse()) done();
});
const op = { tenantId: 'default', actorId: 'operator' };
const caller = (id: string) => ({ ...op, actorId: id });
const live = (m: CrewMember) => m.state === 'active' || m.state === 'spawning';
const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
};
const tasks = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `task-${i}`, description: `work ${i}` }));
const role = (key: string, kind: 'worker' | 'reviewer' = 'worker'): RoleDefinition => ({
  key,
  kind,
  label: key,
  description: key,
  prompt: 'synthetic {crewRunId}',
  model: null,
  tags: [],
});
async function setup(
  backend: string,
  options: {
    cap?: number;
    global?: number;
    tasks?: PlanTaskInput[];
    roles?: RoleDefinition[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-027-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'dirty-source.ts');
  writeFileSync(source, 'accepted uncommitted source');
  const store = backend === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  cleanups.push(() => store.close());
  const clock = new FakeClock(),
    spawner = new FakeSpawner();
  const services = buildServices(
    { ...loadConfig({}), maxWorkers: options.global ?? 16, livenessWindowMs: 1000 },
    store,
    clock,
    spawner,
    new FakeWaker(),
    new FakeThreadResolver(),
    new FakeProjectResolver(),
  );
  for (const definition of options.roles ?? []) services.crewRoles.upsert('default', definition);
  const run = await services.crew.start(op, {
    brief: '027 synthetic scheduler',
    workingContext: { repoPath: dir },
    config: { workerConcurrency: options.cap ?? 2 },
  });
  const members = (key?: string) =>
    store.listCrewMembers(run.id).filter((m) => key === undefined || m.role === key);
  const member = (key: string) => members(key).find(live)!;
  await services.crew.submitPlan(caller(member('planner').id), run.id, options.tasks ?? tasks(2));
  const workers = () =>
    members().filter(
      (m) =>
        m.role !== 'planner' && m.role !== 'reviewer' && m.role !== 'security-reviewer' && live(m),
    );
  return { dir, source, store, services, clock, spawner, run, members, member, workers };
}
function addMember(f: Awaited<ReturnType<typeof setup>>, id: string, key: string) {
  f.store.insertActor({
    id,
    tenantId: 'default',
    kind: 'agent',
    displayName: id,
    createdAt: f.clock.now().toISOString(),
  });
  f.store.insertCrewMember({
    id,
    tenantId: 'default',
    crewRunId: f.run.id,
    role: key,
    state: 'active',
    bbThreadId: `synthetic-${id}`,
    lastHeartbeatAt: null,
    currentActivity: null,
    createdAt: f.clock.now().toISOString(),
  });
}

describe.each(['memory', 'sqlite'])('027 worker replacement (%s)', (backend) => {
  it('does not reserve a frozen custom worker after the global role loses claim authority', async () => {
    const f = await setup(backend, {
      roles: [role('docs')],
      tasks: [
        { id: 'a-docs', description: 'docs', role: 'docs' },
        { id: 'z-valid', description: 'valid' },
      ],
    });
    for (const m of f.workers()) f.store.updateCrewMember({ ...m, state: 'finished' });
    const frozen = f.store.getCrewRun('default', f.run.id)!.config.roles;
    f.services.crewRoles.upsert('default', role('docs', 'reviewer'));
    const operatorRole = f.store.getRoleDefinition('default', 'docs');
    const actors = f.store.listActors('default').length;
    f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
    await flush();
    expect(f.members('docs').filter(live)).toHaveLength(0);
    expect(f.members('worker').filter(live)).toHaveLength(1);
    expect(f.store.listActors('default')).toHaveLength(actors + 1);
    expect(f.services.crew.claimTask(caller(f.member('worker').id), f.run.id)!.id).toBe(
      `${f.run.id}:z-valid`,
    );
    expect(f.store.getCrewRun('default', f.run.id)!.config.roles).toEqual(frozen);
    expect(f.store.getRoleDefinition('default', 'docs')).toEqual(operatorRole);
  });

  it.each([
    { key: 'docs', prompt: '' },
    { key: 'docs', prompt: ' \n\t' },
    { key: 'worker', prompt: '' },
    { key: 'worker', prompt: '  \n' },
  ])(
    'gives blank $key prompt a meaningful rendered worker brief without changing config',
    async ({ key, prompt }) => {
      const f = await setup(backend, {
        roles: [{ ...role(key), prompt }],
        tasks: [{ id: 'work', description: 'work', ...(key === 'worker' ? {} : { role: key }) }],
      });
      const request = f.spawner.requests.find((r) => r.role === key)!;
      const rendered = buildRoleBrief({
        prompt: request.promptTemplate,
        crewRunId: request.crewRunId,
        workingContextPath: request.workingContext.repoPath,
        brief: request.brief,
      });
      for (const required of [
        f.run.id,
        f.dir,
        f.run.brief,
        'crew_claim_task',
        'crew_report_outcome',
        'crew_reserve',
        'crew_heartbeat',
      ])
        expect(rendered).toContain(required);
      expect(f.store.getRoleDefinition('default', key)!.prompt).toBe(prompt);
      expect(
        f.store.getCrewRun('default', f.run.id)!.config.roles!.find((r) => r.key === key)!.prompt,
      ).toBe(prompt);
      expect(f.services.crew.claimTask(caller(f.member(key).id), f.run.id)!.id).toBe(
        `${f.run.id}:work`,
      );
    },
  );

  it('preserves an explicit nonblank template byte for byte', async () => {
    const prompt = 'Specific work in {crewRunId}: {brief}';
    const f = await setup(backend, {
      roles: [{ ...role('docs'), prompt }],
      tasks: [{ id: 'work', description: 'work', role: 'docs' }],
    });
    const request = f.spawner.requests.find((r) => r.role === 'docs')!;
    expect(request.promptTemplate).toBe(prompt);
    expect(
      buildRoleBrief({
        prompt: request.promptTemplate,
        crewRunId: request.crewRunId,
        workingContextPath: request.workingContext.repoPath,
        brief: request.brief,
      }),
    ).toBe(`Specific work in ${f.run.id}: ${f.run.brief}`);
  });

  it('replaces a reaped worker while another worker stays claimed, preserving attempts, accepted work and source', async () => {
    const f = await setup(backend),
      [busy, dying] = f.workers();
    const a = f.services.crew.claimTask(caller(busy!.id), f.run.id)!;
    const b = f.services.crew.claimTask(caller(dying!.id), f.run.id)!;
    const accepted = {
      ...a,
      id: `${f.run.id}:prior-ship`,
      state: 'completed' as const,
      attempt: 3,
      dependsOn: [],
      description: 'accepted prior source',
    };
    f.store.insertTask(accepted);
    f.store.insertReview({
      id: 'old-review',
      tenantId: 'default',
      crewRunId: f.run.id,
      taskId: accepted.id,
      attempt: 2,
      decision: 'NEEDS_WORK',
      feedback: 'historical',
      createdAt: f.clock.now().toISOString(),
    });
    f.store.insertReview({
      id: 'accepted-review',
      tenantId: 'default',
      crewRunId: f.run.id,
      taskId: accepted.id,
      attempt: 3,
      decision: 'SHIP',
      feedback: 'accepted',
      createdAt: f.clock.now().toISOString(),
    });
    const reviews = f.store.listReviewsForTask(accepted.id);
    const busyPath = join(f.dir, 'busy.ts'),
      deadPath = join(f.dir, 'dead.ts');
    f.services.reservations.reserve(caller(busy!.id), busyPath, f.run.id);
    f.services.reservations.reserve(caller(dying!.id), deadPath, f.run.id);
    f.clock.advanceMs(1001);
    for (const m of f.members().filter((m) => m.id !== dying!.id))
      f.services.presence.heartbeat(caller(m.id));
    expect(f.services.reaper.sweep().deadActors).toEqual([dying!.id]);
    await flush();
    expect(f.workers()).toHaveLength(2);
    const replacement = f.workers().find((m) => m.id !== busy!.id)!;
    expect(replacement.id).not.toBe(dying!.id);
    expect(f.store.getTask('default', a.id)).toEqual(a);
    expect(f.store.getTask('default', b.id)).toMatchObject({
      id: b.id,
      state: 'ready',
      attempt: b.attempt,
      claimedBy: null,
      dependsOn: b.dependsOn,
    });
    expect(f.services.crew.claimTask(caller(replacement.id), f.run.id)).toMatchObject({
      id: b.id,
      attempt: b.attempt,
      claimedBy: replacement.id,
    });
    expect(f.store.getTask('default', accepted.id)).toEqual(accepted);
    expect(f.store.listReviewsForTask(accepted.id)).toEqual(reviews);
    expect(f.store.getHeldReservationByPath('default', busyPath, f.run.id)?.holderActorId).toBe(
      busy!.id,
    );
    expect(f.store.getHeldReservationByPath('default', deadPath, f.run.id)).toBeUndefined();
    expect(readFileSync(f.source, 'utf8')).toBe('accepted uncommitted source');
    expect(f.store.getCrewRun('default', f.run.id)!.state).toBe('executing');
    await expect(async () =>
      f.services.crew.claimTask(caller(dying!.id), f.run.id),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each(['active', 'spawning'] as const)(
    'reuses an available %s matching worker instead of duplicating it',
    async (state) => {
      const f = await setup(backend, { cap: 3 }),
        [busy, available] = f.workers();
      f.services.crew.claimTask(caller(busy!.id), f.run.id);
      f.store.updateCrewMember({ ...available!, state });
      const before = f.spawner.requests.length;
      f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
      await flush();
      expect(f.spawner.requests).toHaveLength(before);
      expect(f.workers()).toHaveLength(2);
    },
  );

  it('heals role-specific ready demand alongside busy workers of both roles', async () => {
    const f = await setup(backend, {
      cap: 3,
      roles: [role('docs')],
      tasks: [
        { id: 'code', description: 'code' },
        { id: 'doc-a', description: 'docs A', role: 'docs' },
        { id: 'doc-b', description: 'docs B', role: 'docs' },
      ],
    });
    const code = f.member('worker'),
      docs = f.members('docs').filter(live);
    f.services.crew.claimTask(caller(code.id), f.run.id);
    f.services.crew.claimTask(caller(docs[0]!.id), f.run.id);
    const missing = f.services.crew.claimTask(caller(docs[1]!.id), f.run.id)!;
    f.services.crew.handleActorDead(docs[1]!.id, 'default');
    await flush();
    const replacement = f.members('docs').find((m) => live(m) && m.id !== docs[0]!.id)!;
    expect(replacement).toBeDefined();
    expect(f.services.crew.claimTask(caller(replacement.id), f.run.id)!.id).toBe(missing.id);
    expect(f.workers()).toHaveLength(3);
    expect(
      f
        .members('worker')
        .filter(live)
        .map((m) => m.id),
    ).toEqual([code.id]);
  });

  it('bounds aggregate worker-kind members across roles and excludes planners/reviewers from the per-run worker cap', async () => {
    const f = await setup(backend, {
      cap: 2,
      roles: [role('docs'), role('testing'), role('security-reviewer', 'reviewer')],
      tasks: [
        ...tasks(2),
        { id: 'docs-a', description: 'docs A', role: 'docs' },
        { id: 'testing-a', description: 'testing A', role: 'testing' },
      ],
    });
    expect(f.workers()).toHaveLength(2);
    expect(f.members('planner').filter(live)).toHaveLength(1);
    expect(f.members('reviewer').filter(live)).toHaveLength(1);
    expect(f.members('security-reviewer').filter(live)).toHaveLength(1);
  });

  it('counts unknown live legacy roles conservatively against per-run slots', async () => {
    const f = await setup(backend, {
      tasks: [
        { id: 'gate', description: 'gate' },
        { id: 'next-a', description: 'next', dependsOn: ['gate'] },
        { id: 'next-b', description: 'next', dependsOn: ['gate'] },
      ],
    });
    addMember(f, 'unknown-legacy-live', 'unknown-legacy');
    const worker = f.member('worker'),
      task = f.services.crew.claimTask(caller(worker.id), f.run.id)!;
    await f.services.crew.reportOutcome(caller(worker.id), f.run.id, task.id, 'completed');
    await f.services.crew.submitReview(
      caller(f.member('reviewer').id),
      f.run.id,
      task.id,
      'SHIP',
      'accepted',
    );
    expect(f.workers()).toHaveLength(2);
    expect(f.members('worker').filter(live)).toHaveLength(1);
  });

  it('does not reserve an unclaimable worker in reviewing, then heals after a real executing transition', async () => {
    const f = await setup(backend, { tasks: tasks(1) });
    f.store.updateCrewRun({ ...f.run, state: 'reviewing' });
    f.services.crew.handleActorDead(f.member('worker').id, 'default');
    await flush();
    expect(f.workers()).toHaveLength(0);
    f.store.updateCrewRun({ ...f.store.getCrewRun('default', f.run.id)!, state: 'executing' });
    f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
    await flush();
    expect(f.workers()).toHaveLength(1);
    expect(f.services.crew.claimTask(caller(f.member('worker').id), f.run.id)).not.toBeNull();
  });

  it.each(['unknown', 'reviewer', 'malformed', 'numeric-prompt', 'null-prompt', 'lookup-failure'])(
    'skips %s legacy demand without orphaning an actor or blocking valid work',
    async (mode) => {
      const f = await setup(backend, {
        tasks: [
          { id: 'a-invalid', description: 'legacy' },
          { id: 'z-valid', description: 'valid' },
        ],
      });
      for (const m of f.workers()) f.store.updateCrewMember({ ...m, state: 'finished' });
      const invalid = f.store.getTask('default', `${f.run.id}:a-invalid`)!;
      const badRole = mode === 'reviewer' ? 'reviewer' : 'legacy-role';
      f.store.updateTask({ ...invalid, role: badRole });
      const get = f.services.crewRoles.get.bind(f.services.crewRoles);
      vi.spyOn(f.services.crewRoles, 'get').mockImplementation((tenant, key) => {
        if (key !== 'legacy-role') return get(tenant, key);
        if (['malformed', 'numeric-prompt', 'null-prompt'].includes(mode))
          return {
            ...role(key),
            prompt: (mode === 'numeric-prompt'
              ? 5
              : mode === 'null-prompt'
                ? null
                : undefined) as unknown as string,
          };
        throw new Error(
          mode === 'lookup-failure' ? 'synthetic role lookup failure' : 'unknown role',
        );
      });
      const before = f.store.listActors('default').length;
      f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
      await flush();
      expect(f.workers()).toHaveLength(1);
      expect(f.workers()[0]!.role).toBe('worker');
      expect(f.store.listActors('default')).toHaveLength(before + 1);
      expect(f.members(badRole).filter(live)).toHaveLength(0);
      expect(f.services.crew.claimTask(caller(f.member('worker').id), f.run.id)!.id).toBe(
        `${f.run.id}:z-valid`,
      );
    },
  );

  it('captures a resolved legacy worker definition once, before reserving the actor', async () => {
    const f = await setup(backend, { tasks: tasks(1) });
    for (const m of f.workers()) f.store.updateCrewMember({ ...m, state: 'finished' });
    const task = f.store.getTask('default', `${f.run.id}:task-0`)!;
    f.store.updateTask({ ...task, role: 'legacy-valid' });
    const get = f.services.crewRoles.get.bind(f.services.crewRoles);
    let calls = 0;
    vi.spyOn(f.services.crewRoles, 'get').mockImplementation((tenant, key) => {
      if (key !== 'legacy-valid') return get(tenant, key);
      if (++calls > 1) throw new Error('second resolution would strand reserved actor');
      return role(key);
    });
    f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
    await flush();
    expect(calls).toBe(1);
    expect(f.members('legacy-valid').filter(live)).toHaveLength(1);
  });

  it('bounds failed spawn attempts and finalizes each reserved worker as dead', async () => {
    const f = await setup(backend);
    for (const m of f.workers()) f.store.updateCrewMember({ ...m, state: 'finished' });
    const spawn = f.spawner.spawn.bind(f.spawner);
    let attempts = 0;
    f.spawner.spawn = async (input) => {
      await spawn(input);
      attempts++;
      throw new Error('synthetic provider preparation failed');
    };
    f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
    await flush();
    expect(attempts).toBe(2);
    expect(f.members('worker').filter((m) => m.state === 'spawning')).toHaveLength(0);
    expect(f.members('worker').filter((m) => m.state === 'dead')).toHaveLength(2);
    expect(
      f.store.listCrewActivity(f.run.id).filter((e) => e.summary === 'worker failed to spawn'),
    ).toHaveLength(2);
  });

  it('rolls back actor creation if the atomic member reservation fails', async () => {
    const f = await setup(backend);
    for (const m of f.workers()) f.store.updateCrewMember({ ...m, state: 'finished' });
    const actors = f.store.listActors('default'),
      members = f.members().length;
    const insert = f.store.insertCrewMember.bind(f.store);
    vi.spyOn(f.store, 'insertCrewMember').mockImplementation((member) => {
      if (member.role === 'worker') throw new Error('synthetic reservation write failure');
      insert(member);
    });
    f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
    await flush();
    expect(f.store.listActors('default')).toEqual(actors);
    expect(f.members()).toHaveLength(members);
    expect(f.workers()).toHaveLength(0);
  });

  it('does not spawn when the claimed task cap is full even if a member holds multiple tasks', async () => {
    const f = await setup(backend, { tasks: tasks(4) }),
      [busy, other] = f.workers();
    f.services.crew.claimTask(caller(busy!.id), f.run.id);
    f.services.crew.claimTask(caller(busy!.id), f.run.id);
    f.store.updateCrewMember({ ...other!, state: 'finished' });
    const before = f.spawner.requests.length;
    f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
    await flush();
    expect(f.spawner.requests).toHaveLength(before);
    expect(f.workers()).toHaveLength(1);
    expect(f.services.crew.claimTask(caller(busy!.id), f.run.id)).toBeNull();
  });

  it.each(['pause', 'cancel'] as const)(
    'makes no additional worker admission after %s during an in-flight spawn',
    async (action) => {
      const f = await setup(backend);
      for (const m of f.workers()) f.store.updateCrewMember({ ...m, state: 'finished' });
      const spawn = f.spawner.spawn.bind(f.spawner);
      let attempts = 0;
      f.spawner.spawn = async (input) => {
        const result = await spawn(input);
        attempts++;
        if (action === 'pause') f.services.crew.pause(op, f.run.id);
        else f.services.crew.cancel(op, f.run.id);
        return result;
      };
      f.services.crew.handleActorDead(f.member('reviewer').id, 'default');
      await flush();
      expect(attempts).toBe(1);
      expect(f.store.getCrewRun('default', f.run.id)!.state).toBe(
        action === 'pause' ? 'paused' : 'stopped',
      );
    },
  );

  it('keeps simultaneous death/heal passes within reserved capacity while spawns are pending', async () => {
    const f = await setup(backend),
      [a, b] = f.workers();
    f.services.crew.claimTask(caller(a!.id), f.run.id);
    f.services.crew.claimTask(caller(b!.id), f.run.id);
    const spawn = f.spawner.spawn.bind(f.spawner);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0,
      maxLive = 0;
    f.spawner.spawn = async (input) => {
      const result = await spawn(input);
      attempts++;
      maxLive = Math.max(maxLive, f.workers().length);
      await gate;
      return result;
    };
    const peer = buildServices(
      f.services.config,
      f.store,
      f.clock,
      f.spawner,
      new FakeWaker(),
      new FakeThreadResolver(),
      new FakeProjectResolver(),
    );
    f.services.crew.handleActorDead(a!.id, 'default');
    peer.crew.handleActorDead(b!.id, 'default');
    f.services.crew.handleActorDead(a!.id, 'default');
    await flush();
    expect(attempts).toBe(2);
    expect(maxLive).toBeLessThanOrEqual(2);
    release();
    await flush();
    expect(f.workers()).toHaveLength(2);
    const claimed = f.workers().map((m) => f.services.crew.claimTask(caller(m.id), f.run.id)!.id);
    expect(new Set(claimed).size).toBe(2);
  });

  it('honors existing global all-member headroom across runs even with local worker slots free', async () => {
    const f = await setup(backend, {
      cap: 4,
      global: 8,
      tasks: [
        { id: 'gate', description: 'gate' },
        ...tasks(3).map((t) => ({ ...t, dependsOn: ['gate'] })),
      ],
    });
    const other = await f.services.crew.start(op, {
      brief: 'other synthetic run',
      workingContext: { repoPath: f.dir },
      config: { workerConcurrency: 3 },
    });
    const otherPlanner = f.store.listCrewMembers(other.id).find((m) => m.role === 'planner')!;
    await f.services.crew.submitPlan(caller(otherPlanner.id), other.id, tasks(3));
    expect(f.store.countLiveCrewWorkers('default')).toBe(8);
    const worker = f.member('worker'),
      gate = f.services.crew.claimTask(caller(worker.id), f.run.id)!;
    await f.services.crew.reportOutcome(caller(worker.id), f.run.id, gate.id, 'completed');
    await f.services.crew.submitReview(
      caller(f.member('reviewer').id),
      f.run.id,
      gate.id,
      'SHIP',
      'accepted',
    );
    expect(f.workers()).toHaveLength(1);
    expect(f.store.countLiveCrewWorkers('default')).toBe(8);
  });
});
