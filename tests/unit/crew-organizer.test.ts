import { describe, expect, it } from 'vitest';
import {
  createCrewOrganizer,
  type Management,
  type NativeAdapter,
  type ThreadView,
} from '../../bb-plugin-postbox/crew-organizer';
import type { RunDetail, RunSummary } from '../../bb-plugin-postbox/server';

function fixture() {
  const runs: RunDetail[] = ['a', 'b'].map((id) => ({
    id,
    title: `Crew ${id}`,
    state: 'executing',
    createdAt: '',
    summary: null,
    members: [
      {
        id: `${id}p`,
        role: 'planner',
        state: 'active',
        bbThreadId: `${id}p`,
        currentActivity: null,
      },
      {
        id: `${id}w`,
        role: 'worker',
        state: 'active',
        bbThreadId: `${id}w`,
        currentActivity: null,
      },
    ],
    tasks: [
      {
        id: `${id}t`,
        description: 'Fix #123',
        dependsOn: [],
        state: 'claimed',
        claimedBy: `${id}w`,
        attempt: 0,
      },
    ],
  }));
  const threads = new Map<string, ThreadView>();
  const metadata = new Map<string, Management>();
  for (const run of runs)
    for (const member of run.members)
      threads.set(member.id, {
        id: member.id,
        title: `postbox ${member.role} ${run.id}`,
        parentThreadId: null,
        archivedAt: null,
        deletedAt: null,
        pinnedAt: null,
        status: 'idle',
        runtimeStatus: 'idle',
        background: 0,
        queued: 0,
        environmentId: 'shared',
      });
  const native: NativeAdapter = {
    async get(id) {
      const value = threads.get(id);
      if (!value) throw new Error('missing');
      return { ...value };
    },
    async metadata(id) {
      return metadata.get(id) ?? null;
    },
    async setMetadata(id, value) {
      metadata.set(id, structuredClone(value));
    },
    async update(id, field, value) {
      const t = threads.get(id)!;
      if (field === 'title') t.title = value;
      else t.parentThreadId = value;
    },
    async safe(id) {
      const t = threads.get(id)!;
      return t.pinnedAt ? 'pinned' : t.status !== 'idle' ? 'active' : null;
    },
    async descendants(id) {
      return [...threads.values()].filter((t) => t.parentThreadId === id).map((t) => t.id);
    },
    async archive(id) {
      threads.get(id)!.archivedAt = 1;
      return [id];
    },
  };
  const source = {
    async listRuns() {
      return runs as unknown as RunSummary[];
    },
    async getRun(id: string) {
      return structuredClone(runs.find((r) => r.id === id)!);
    },
  };
  return {
    runs,
    threads,
    metadata,
    native,
    source,
    organizer: createCrewOrganizer(source, native),
  };
}
describe('crew organizer', () => {
  it('groups two runs and tracks tasks while preserving later edits', async () => {
    const f = fixture();
    await f.organizer.reconcile();
    expect(f.threads.get('aw')!.parentThreadId).toBe('ap');
    expect(f.threads.get('bw')!.parentThreadId).toBe('bp');
    expect(f.threads.get('ap')!.title).toContain('Crew a');
    expect(f.threads.get('aw')!.title).toContain('#123');
    f.runs[0]!.tasks[0]!.description = 'Fix #456';
    await f.organizer.reconcile();
    expect(f.threads.get('aw')!.title).toContain('#456');
    f.threads.get('aw')!.title = 'Manual';
    f.threads.get('aw')!.parentThreadId = 'custom';
    await createCrewOrganizer(f.source, f.native).reconcile();
    expect(f.threads.get('aw')!.title).toBe('Manual');
    expect(f.threads.get('aw')!.parentThreadId).toBe('custom');
  });
  it('titles the current claim rather than a completed claim', async () => {
    const f = fixture();
    f.runs[0]!.tasks[0]!.state = 'completed';
    f.runs[0]!.tasks.push({
      id: 'new',
      description: 'Current #888',
      dependsOn: [],
      state: 'claimed',
      claimedBy: 'aw',
      attempt: 0,
    });
    await f.organizer.reconcile();
    expect(f.threads.get('aw')!.title).toContain('#888');
  });
  it.each(['safety', 'membership'] as const)(
    'rechecks %s after cascade inspection',
    async (change) => {
      const f = fixture();
      f.runs[0]!.state = 'done';
      const descendants = f.native.descendants;
      f.native.descendants = async (id) => {
        const result = await descendants(id);
        if (id === 'aw') {
          if (change === 'safety') f.threads.get(id)!.status = 'active';
          else f.runs[0]!.members = f.runs[0]!.members.filter((m) => m.id !== 'aw');
        }
        return result;
      };
      await f.organizer.cleanup();
      expect(f.threads.get('aw')!.archivedAt).toBeNull();
    },
  );
  it('persists relinquished fields when a manual edit returns to the old managed value', async () => {
    const f = fixture();
    await f.organizer.reconcile();
    const managedTitle = f.threads.get('aw')!.title;
    const managedParent = f.threads.get('aw')!.parentThreadId;
    f.threads.get('aw')!.title = 'Manual';
    f.threads.get('aw')!.parentThreadId = 'custom';
    await f.organizer.reconcile();
    f.threads.get('aw')!.title = managedTitle;
    f.threads.get('aw')!.parentThreadId = managedParent;
    f.runs[0]!.tasks[0]!.description = 'New #999';
    f.runs[0]!.members[0]!.bbThreadId = 'new-root';
    f.threads.set('new-root', { ...f.threads.get('ap')!, id: 'new-root' });
    await createCrewOrganizer(f.source, f.native).reconcile();
    expect(f.threads.get('aw')!.title).toBe(managedTitle);
    expect(f.threads.get('aw')!.parentThreadId).toBe(managedParent);
  });
  it('rechecks cascade after final target safety read', async () => {
    const f = fixture();
    f.runs[0]!.state = 'done';
    let reads = 0;
    const safe = f.native.safe;
    f.native.safe = async (id) => {
      const result = await safe(id);
      if (id === 'aw' && ++reads === 2)
        f.threads.set('foreign', { ...f.threads.get('aw')!, id: 'foreign', parentThreadId: 'aw' });
      return result;
    };
    await f.organizer.cleanup();
    expect(f.threads.get('aw')!.archivedAt).toBeNull();
  });
  it('is idempotent and reports an unavailable coordinator', async () => {
    const f = fixture();
    await f.organizer.reconcile();
    expect((await f.organizer.reconcile()).updated).toBe(0);
    f.threads.delete('ap');
    f.threads.get('aw')!.parentThreadId = null;
    const result = await f.organizer.reconcile();
    expect(
      result.entries.some((e) => e.threadId === 'aw' && e.reason === 'Coordinator unavailable'),
    ).toBe(true);
    expect(f.threads.get('aw')!.parentThreadId).toBeNull();
  });
  it('bounds preview entries while preserving counts', async () => {
    const f = fixture();
    f.runs[0]!.state = 'done';
    const template = f.runs[0]!.members[1]!;
    for (let i = 0; i < 110; i++) {
      const id = `extra${i}`;
      f.runs[0]!.members.push({ ...template, id, bbThreadId: id });
      f.threads.set(id, { ...f.threads.get('aw')!, id });
    }
    const result = await f.organizer.previewCleanup();
    expect(result.eligible).toBe(112);
    expect(result.entries).toHaveLength(100);
    expect(result.omitted).toBe(12);
    expect(f.metadata.size).toBe(0);
  });
  it('reports a partial archive failure and retries successfully', async () => {
    const f = fixture();
    f.runs[0]!.state = 'done';
    const archive = f.native.archive;
    let failed = false;
    f.native.archive = async (id) => {
      if (id === 'aw' && !failed) {
        failed = true;
        throw new Error('temporary');
      }
      return archive(id);
    };
    const first = await f.organizer.cleanup();
    expect(first.errors).toBe(1);
    expect(f.threads.get('aw')!.archivedAt).toBeNull();
    expect((await f.organizer.cleanup()).archived).toBe(1);
  });
  it.each(['active', 'pinned', 'run', 'membership'] as const)(
    'rechecks %s after the final cascade inspection',
    async (change) => {
      const f = fixture();
      f.runs[0]!.state = 'done';
      const descendants = f.native.descendants;
      let inspections = 0;
      f.native.descendants = async (id) => {
        const result = await descendants(id);
        if (id === 'aw' && ++inspections === 2) {
          if (change === 'active') f.threads.get(id)!.status = 'active';
          if (change === 'pinned') f.threads.get(id)!.pinnedAt = 1;
          if (change === 'run') f.runs[0]!.state = 'executing';
          if (change === 'membership')
            f.runs[0]!.members = f.runs[0]!.members.filter((m) => m.id !== 'aw');
        }
        return result;
      };
      await f.organizer.cleanup();
      expect(f.threads.get('aw')!.archivedAt).toBeNull();
    },
  );
  it('persists an initially custom coordinator title even without other changes', async () => {
    const f = fixture();
    f.threads.get('ap')!.title = 'Custom coordinator';
    await f.organizer.reconcile();
    f.threads.get('ap')!.title = 'postbox planner a';
    await createCrewOrganizer(f.source, f.native).reconcile();
    expect(f.threads.get('ap')!.title).toBe('postbox planner a');
  });
  it('keeps managing a parent after finalization failure and a task change', async () => {
    const f = fixture();
    let parentUpdated = false;
    let failed = false;
    const update = f.native.update;
    f.native.update = async (id, field, value) => {
      await update(id, field, value);
      if (id === 'aw' && field === 'parent') parentUpdated = true;
    };
    const write = f.native.setMetadata;
    f.native.setMetadata = async (id, value) => {
      if (id === 'aw' && parentUpdated && !failed && !value.pending) {
        failed = true;
        throw new Error('finalization failed');
      }
      await write(id, value);
    };
    expect((await f.organizer.reconcile()).errors).toBe(1);
    f.runs[0]!.tasks[0]!.description = 'Next #999';
    await createCrewOrganizer(f.source, f.native).reconcile();
    expect(f.metadata.get('aw')!.parent).toBe('ap');
    f.threads.set('replacement', { ...f.threads.get('ap')!, id: 'replacement' });
    f.runs[0]!.members[0]!.bbThreadId = 'replacement';
    await createCrewOrganizer(f.source, f.native).reconcile();
    expect(f.threads.get('aw')!.parentThreadId).toBe('replacement');
  });
  it('recovers a pending parent before updating the title', async () => {
    const f = fixture();
    f.threads.get('aw')!.parentThreadId = 'ap';
    f.metadata.set('aw', {
      version: 1,
      runId: 'a',
      memberId: 'aw',
      title: f.threads.get('aw')!.title,
      parent: null,
      pending: { field: 'parent', old: null, desired: 'ap' },
    });
    await f.organizer.reconcile();
    expect(f.metadata.get('aw')!.parent).toBe('ap');
    expect(f.metadata.get('aw')!.pending).toBeUndefined();
  });
  it('retains the last managed task after completion until the next claim', async () => {
    const f = fixture();
    f.runs[0]!.tasks[0]!.state = 'completed';
    f.runs[0]!.tasks.push({
      id: 'current',
      description: 'Fix #456',
      dependsOn: [],
      state: 'claimed',
      claimedBy: 'aw',
      attempt: 0,
    });
    await f.organizer.reconcile();
    expect(f.threads.get('aw')!.title).toContain('#456');
    f.runs[0]!.tasks[1]!.state = 'completed';
    await createCrewOrganizer(f.source, f.native).reconcile();
    expect(f.threads.get('aw')!.title).toContain('#456');
    f.runs[0]!.tasks.push({
      id: 'next',
      description: 'Fix #789',
      dependsOn: [],
      state: 'claimed',
      claimedBy: 'aw',
      attempt: 0,
    });
    await f.organizer.reconcile();
    expect(f.threads.get('aw')!.title).toContain('#789');
  });
  it('keeps role and issue visible in a long crew brief', async () => {
    const f = fixture();
    f.runs[0]!.title =
      'Crew tag: crew/cobranza. This is the CONSOLIDATED continuation ' +
      'long context '.repeat(12);
    f.runs[0]!.tasks[0]!.description = 'Address ' + 'long task context '.repeat(12) + '#123';
    await f.organizer.reconcile();
    const title = f.threads.get('aw')!.title!;
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title).toContain('worker');
    expect(title).toContain('#123');
  });
  it('previews without mutation and archives only safe terminal members', async () => {
    const f = fixture();
    await f.organizer.reconcile();
    f.runs[0]!.state = 'done';
    f.threads.get('aw')!.pinnedAt = 1;
    const before = structuredClone([...f.threads]);
    const preview = await f.organizer.previewCleanup();
    expect(preview.eligible).toBe(0);
    expect([...f.threads]).toEqual(before);
    expect(f.metadata.size).toBe(4);
    await f.organizer.cleanup();
    expect(f.threads.get('aw')!.archivedAt).toBeNull();
    expect(f.threads.get('ap')!.archivedAt).toBeNull();
    expect(f.threads.get('bp')!.archivedAt).toBeNull();
  });
  it('recovers a successful update when final metadata write fails', async () => {
    const f = fixture();
    let updated = false;
    let failed = false;
    const originalUpdate = f.native.update;
    f.native.update = async (id, field, value) => {
      await originalUpdate(id, field, value);
      updated = true;
    };
    const original = f.native.setMetadata;
    f.native.setMetadata = async (id, value) => {
      if (updated && !failed) {
        failed = true;
        throw new Error('metadata failure');
      }
      await original(id, value);
    };
    expect((await f.organizer.reconcile()).errors).toBe(1);
    f.native.setMetadata = original;
    await f.organizer.reconcile();
    f.runs[0]!.tasks[0]!.description = 'Fix #777';
    await f.organizer.reconcile();
    expect(f.threads.get('aw')!.title).toContain('#777');
  });
  it('rechecks safety after preview and refuses foreign hidden dependents', async () => {
    const f = fixture();
    f.runs[0]!.state = 'done';
    expect((await f.organizer.previewCleanup()).eligible).toBe(2);
    f.threads.get('aw')!.status = 'active';
    const descendants = f.native.descendants;
    f.native.descendants = async (id) => (id === 'ap' ? ['foreign-hidden'] : descendants(id));
    const result = await f.organizer.cleanup();
    expect(result.archived).toBe(0);
    expect(f.threads.get('ap')!.archivedAt).toBeNull();
    expect(f.threads.get('aw')!.archivedAt).toBeNull();
  });
  it('preserves a custom coordinator title and rejects foreign metadata', async () => {
    const f = fixture();
    f.threads.get('ap')!.title = 'Kris · Runtime migration';
    f.metadata.set('aw', {
      version: 1,
      runId: 'foreign',
      memberId: 'aw',
      title: f.threads.get('aw')!.title,
    });
    await f.organizer.reconcile();
    expect(f.threads.get('ap')!.title).toBe('Kris · Runtime migration');
    expect(f.threads.get('aw')!.parentThreadId).toBeNull();
  });
});

describe('crew visibility policy', () => {
  it('enforces visibility only for authoritative members and avoids no-op refreshes', async () => {
    const f = fixture();
    const visibility = new Map([...f.threads.keys()].map((id) => [id, 'visible']));
    visibility.set('personal', 'visible');
    let refreshes = 0;
    const source = {
      ...f.source,
      async refreshRun(id: string) {
        refreshes++;
        return f.source.getRun(id);
      },
    };
    const native = {
      ...f.native,
      async get(id: string) {
        return { ...(await f.native.get(id)), visibility: visibility.get(id) };
      },
      async setVisibility(id: string, value: string) {
        visibility.set(id, value);
      },
    };
    // The third argument is intentionally exercised against the existing export for RED.
    const create = createCrewOrganizer as unknown as (
      runs: typeof source,
      adapter: typeof native,
      desired: string,
    ) => ReturnType<typeof createCrewOrganizer>;
    const policy = create(source, native, 'hidden');
    await policy.reconcile();
    expect(
      [...visibility.entries()]
        .filter(([id]) => id !== 'personal')
        .every(([, v]) => v === 'hidden'),
    ).toBe(true);
    expect(visibility.get('personal')).toBe('visible');
    refreshes = 0;
    await policy.reconcile();
    expect(refreshes).toBe(0);
    await create(source, native, 'visible').reconcile();
    expect(visibility.get('aw')).toBe('visible');
  });
  it('reports failed visibility and retries while counting prior successful effects', async () => {
    const f = fixture();
    const values = new Map([...f.threads.keys()].map((id) => [id, 'visible']));
    let fail = true;
    const native = {
      ...f.native,
      async get(id: string) {
        return { ...(await f.native.get(id)), visibility: values.get(id) };
      },
      async setVisibility(id: string, value: string) {
        if (id === 'aw' && fail) throw new Error('failed');
        values.set(id, value);
      },
    };
    const create = createCrewOrganizer as unknown as (
      runs: typeof f.source,
      adapter: typeof native,
      desired: string,
    ) => ReturnType<typeof createCrewOrganizer>;
    const policy = create(f.source, native, 'hidden');
    const result = await policy.reconcile();
    expect(result.errors).toBe(1);
    expect(result.updated).toBeGreaterThan(0);
    fail = false;
    await policy.reconcile();
    expect(values.get('aw')).toBe('hidden');
  });
});

it('refreshes authority before visibility and records partial success on later failure', async () => {
  const f = fixture();
  const visibility = new Map([...f.threads.keys()].map((id) => [id, 'visible']));
  const source = {
    ...f.source,
    async refreshRun(id: string) {
      const run = await f.source.getRun(id);
      run.members = run.members.filter((m) => m.id !== 'bw');
      return run;
    },
  };
  const native = {
    ...f.native,
    async get(id: string) {
      return { ...(await f.native.get(id)), visibility: visibility.get(id) };
    },
    async setVisibility(id: string, value: string) {
      visibility.set(id, value);
    },
    async metadata(id: string) {
      if (id === 'aw') throw new Error('metadata failure');
      return f.native.metadata(id);
    },
  };
  const create = createCrewOrganizer as unknown as (
    runs: typeof source,
    adapter: typeof native,
    desired: string,
  ) => ReturnType<typeof createCrewOrganizer>;
  const result = await create(source, native, 'hidden').reconcile();
  expect(visibility.get('bw')).toBe('visible');
  expect(visibility.get('aw')).toBe('hidden');
  expect(result.entries).toContainEqual(
    expect.objectContaining({ threadId: 'aw', outcome: 'updated' }),
  );
  expect(result.entries).toContainEqual(
    expect.objectContaining({ threadId: 'aw', outcome: 'error' }),
  );
});

it('refreshes membership using getRun when refreshRun is absent, but not for visibility no-ops', async () => {
  const f = fixture();
  await f.organizer.reconcile();
  const visibility = new Map([...f.threads.keys()].map((id) => [id, 'hidden']));
  visibility.set('aw', 'visible');
  const calls: string[] = [];
  const source = {
    ...f.source,
    async getRun(id: string) {
      calls.push(id);
      const run = await f.source.getRun(id);
      if (id === 'a' && calls.filter((call) => call === 'a').length > 1) {
        run.members = run.members.filter((member) => member.id !== 'aw');
      }
      return run;
    },
  };
  const native = {
    ...f.native,
    async get(id: string) {
      return {
        ...(await f.native.get(id)),
        visibility: visibility.get(id) as 'hidden' | 'visible',
      };
    },
    async setVisibility(id: string, value: 'hidden' | 'visible') {
      visibility.set(id, value);
    },
  };
  const result = await createCrewOrganizer(source, native, 'hidden').reconcile();
  expect(visibility.get('aw')).toBe('visible');
  expect(result.entries).toContainEqual(
    expect.objectContaining({
      threadId: 'aw',
      outcome: 'skipped',
      reason: 'Run or membership changed',
    }),
  );
  expect(calls.filter((id) => id === 'a')).toHaveLength(2);
  expect(calls.filter((id) => id === 'b')).toHaveLength(1);
});
