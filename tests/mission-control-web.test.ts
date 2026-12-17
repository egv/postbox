import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config';
import { newId } from '../src/domain/ids';
import { makeHarness, type TestHarness } from './helpers';
import { envelope, hash, tenant, tokens } from './helpers/shared-026';
import { coordinationHarness, renewal, type Assignment } from './helpers/shared-026.coordination';
import { githubHarness } from './helpers/shared-026.github';

let h: TestHarness | undefined;
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});

class ElementFixture {
  readonly dataset: Record<string, string> = {};
  readonly children: Array<ElementFixture | string> = [];
  textContent: string | number = '';
  get childElementCount() {
    return this.children.length;
  }
  get text(): string {
    return (
      String(this.textContent) +
      this.children.map((child) => (typeof child === 'string' ? child : child.text)).join(' ')
    );
  }
  append(...children: Array<ElementFixture | string>) {
    this.children.push(...children);
  }
  replaceChildren(...children: Array<ElementFixture | string>) {
    this.children.splice(0, this.children.length, ...children);
  }
  addEventListener() {}
  setAttribute() {}
}

it('serves a self-contained dashboard and a deep-linked board with waves and live silence', async () => {
  h = await makeHarness();
  const crew = h.services.crew;
  const operator = { tenantId: 'default', actorId: 'operator' };
  const run = await crew.start(operator, {
    brief: 'Build /home/private/repo with Bearer abc-secret and unlabelled-secret <img src=x>',
    workingContext: { repoPath: '/tmp/web-project' },
  });
  const store = h.services.store;
  const callerFor = (role: string) => ({
    ...operator,
    actorId: store.listCrewMembers(run.id).find((member) => member.role === role)!.id,
  });
  await crew.submitPlan(callerFor('planner'), run.id, [
    { id: 'abc-secret', description: 'Edit /home/private/work.ts' },
    { id: 'next', description: 'API_TOKEN=environment-secret', dependsOn: ['abc-secret'] },
  ]);
  const worker = callerFor('worker');
  const claimed = crew.claimTask(worker, run.id)!;
  const until = h.clock.now().getTime() + 3600000;
  store.saveInput({
    tenantId: 'default',
    runId: run.id,
    kind: 'question',
    key: 'private-item',
    value: {
      threadId: 'private-origin',
      memberAlias: 'private-alias',
      duties: {},
      question: {
        kind: 'question',
        runId: run.id,
        itemId: 'private-item',
        version: 2,
        scope: { phase: 'worker', taskId: claimed.id, attempt: claimed.attempt },
        category: 'technical',
        askerActorId: worker.actorId,
        roleKey: 'worker',
        state: 'waiting_owner',
        holdActive: true,
        recipient: 'current',
        question: 'private-body',
        references: ['private-ref'],
        createdAt: run.createdAt,
        updatedAt: run.createdAt,
        deferredUntil: new Date(until).toISOString(),
      },
    },
  });
  h.services.presence.heartbeat(worker, undefined, { phase: 'testing', summary: 'tok_private' });
  h.clock.advanceMs(360_000);
  h.services.presence.heartbeat(worker);
  const paused = await crew.start(operator, {
    brief: 'Needs approval',
    workingContext: run.workingContext,
  });
  store.updateCrewRun({ ...paused, state: 'paused', summary: { ownerNeeded: true } });
  const historical = newId();
  store.insertCrewRun({
    ...paused,
    id: historical,
    state: 'done',
    updatedAt: '2025-12-30T00:00:00.000Z',
  });

  const page = await h.app.inject(`/mission-control?run=${run.id}&projectPath=/tmp/web-project`);
  expect(page.statusCode).toBe(200);
  expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
  const csp = page.headers['content-security-policy'];
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).not.toContain('unsafe-inline');
  for (const tag of ['script', 'style']) {
    const contents = page.body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1];
    expect(contents).toBeTruthy();
    expect(csp).toContain(
      `${tag}-src 'sha256-${createHash('sha256').update(contents!).digest('base64')}'`,
    );
  }
  for (const text of [
    'Now Pulse',
    'Needs Author',
    'Needs Supervisor',
    'Deferred',
    'Overdue',
    'Recently Finished (24h)',
    'History',
    'Live Contributor Pool',
    'Code Review',
    'Silent ',
    "get('run')",
    '3000',
    'textContent',
  ])
    expect(page.body).toContain(text);

  const data = await h.app.inject(
    '/mission-control/data?projectPath=/tmp/web-project&history=true',
  );
  const board = await h.app.inject(
    `/mission-control/runs/${run.id}/board?projectPath=/tmp/web-project`,
  );
  expect(data.statusCode).toBe(200);
  expect(board.statusCode).toBe(200);
  expect(data.headers['cache-control']).toBe('no-store');
  const snapshot = data.json();
  expect(snapshot.buckets.needsAttention).toMatchObject([{ runId: paused.id, ownerNeeded: true }]);
  expect(snapshot.buckets.historyCount).toBe(1);
  expect(snapshot.history).toMatchObject([{ runId: historical }]);
  expect(snapshot.attentionCounts).toMatchObject({ silentSlots: 1, needsAuthor: 1, deferred: 1 });
  expect(board.json().tasks[0]).toMatchObject({
    ownerNeeded: false,
    attention: [
      { kind: 'deferred', reason: 'technical', deferredUntil: new Date(until).toISOString() },
    ],
  });
  expect(snapshot.contributorPool).toContainEqual(
    expect.objectContaining({
      providers: ['bb'],
      busySlots: 1,
      maxSlots: 1,
      activeAssignments: [
        expect.objectContaining({
          pulse: expect.objectContaining({
            phase: 'testing',
            summary: 'Running tests',
            silentSeconds: 360,
            isSilent: true,
          }),
        }),
      ],
    }),
  );
  expect(board.json()).toMatchObject({
    runId: run.id,
    currentWave: 1,
    totalWaves: 2,
    horizon: { calibrating: true, estimatedRemainingSeconds: null },
    tasks: [
      { taskId: 'task-1', title: 'Task 1', stage: 'in_dev', attempt: 0 },
      {
        taskId: 'task-2',
        title: 'Task 2',
        waveIndex: 2,
        dependsOn: ['task-1'],
        findingsSummary: { p1: 0, p2: 0, p3: 0 },
      },
    ],
  });
  expect(
    (await h.app.inject(`/mission-control/runs/${run.id}/board?projectPath=/other`)).statusCode,
  ).toBe(404);
  for (const response of [page, data, board]) {
    for (const value of [
      'abc-secret',
      'unlabelled-secret',
      'environment-secret',
      'tok_private',
      'private-item',
      'private-body',
      'private-ref',
      'private-origin',
      'private-alias',
      '/home/private',
      '/tmp/web-project',
      '<img src=x>',
    ])
      expect(response.body).not.toContain(value);
  }

  const nodes = new Map<string, ElementFixture>();
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new ElementFixture());
    return nodes.get(id)!;
  };
  const fetched: string[] = [];
  const app = h.app;
  const delay = await new Promise<number>((done) => {
    runInNewContext(page.body.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
      URLSearchParams,
      location: {
        pathname: '/mission-control',
        search: `?run=${run.id}&projectPath=%2Ftmp%2Fweb-project`,
      },
      document: { getElementById: node, createElement: () => new ElementFixture() },
      clearTimeout: () => undefined,
      setTimeout: (_poll: unknown, interval: number) => done(interval),
      fetch: async (url: string) => {
        fetched.push(url);
        const response = await app.inject(url);
        return {
          ok: response.statusCode === 200,
          status: response.statusCode,
          json: () => response.json(),
        };
      },
    });
  });
  expect(delay).toBe(3000);
  expect(fetched).toEqual(['/mission-control/data?projectPath=%2Ftmp%2Fweb-project']);
  expect(node('board').text).toContain('Wave 1 of 2 (calibrating)');
  expect(node('board').text).toContain('Waiting for Task 1');
  expect(node('running').text).toContain('Deferred');
  expect(node('board').text).toContain('Deferred');
  expect(node('inspector').text).toContain(
    'Technical coordination until ' +
      new Date(until).toISOString().replace('T', ' ').slice(0, 16) +
      ' UTC',
  );
  expect(node('pool').text).toContain('Running tests');
  expect(node('pool').text).toContain('Silent 6m');
});

it('keeps anonymous multi-auth viewers in the default tenant and requires credentials for mutations', async () => {
  h = await makeHarness({ authMode: 'multi' });
  const publicActor = h.services.credentials.provision('default', 'Operator', 'human');
  const otherActor = h.services.credentials.provision('other', 'Other', 'human');
  const start = (caller: typeof publicActor) =>
    h!.services.crew.start(caller, {
      brief: `Leaked value ${caller.token}`,
      workingContext: { repoPath: '/home/private/tenant-repo' },
    });
  const publicRun = await start(publicActor);
  const other = await start(otherActor);
  expect((await h.app.inject('/v1/crew/now')).statusCode).toBe(401);
  const view = await h.app.inject('/mission-control/data');
  expect(view.statusCode).toBe(200);
  expect(view.json().buckets.active).toMatchObject([{ runId: publicRun.id }]);
  expect(view.body).not.toContain(other.id);
  expect(view.body).not.toContain(publicActor.token);
  expect(view.body).not.toContain(createHash('sha256').update(publicActor.token).digest('hex'));
  expect((await h.app.inject(`/mission-control/runs/${other.id}/board`)).statusCode).toBe(404);
  const authenticated = await h.app.inject({
    url: '/mission-control/data',
    headers: { authorization: `Bearer ${otherActor.token}` },
  });
  expect(authenticated.json().buckets.active).toMatchObject([{ runId: other.id }]);
  expect(authenticated.body).not.toContain(publicRun.id);
  expect(authenticated.body).not.toContain(otherActor.token);
  expect(
    (await h.app.inject({ method: 'POST', url: `/v1/crew/runs/${publicRun.id}/pause` })).statusCode,
  ).toBe(401);
  expect((await h.app.inject({ method: 'POST', url: '/mission-control/data' })).statusCode).toBe(
    404,
  );
});

it('publishes only explicitly selected shared scopes across the sidebar, archive and board', async () => {
  const shared = await githubHarness();
  try {
    await shared.bootstrap();
    const { runId } = (await shared.services.shared!.execute('admit', tokens.operator, {
      ...envelope('web-view'),
      scopeId: 'scope',
      parentIssueId: '30',
      parentIssueNumber: 1,
    })) as { runId: string };
    const scope = shared.store.getSharedScope(tenant, 'scope')!;
    shared.store.putSharedScope({ ...scope, scopeId: 'private-scope' });
    const run = shared.store.getCrewRun(tenant, runId)!;
    const metadata = shared.store.getSharedRun(tenant, runId)!;
    const hidden = newId();
    const archived = newId();
    const hiddenArchived = newId();
    shared.store.insertCrewRun({ ...run, id: hidden });
    shared.store.putSharedRun({
      ...metadata,
      runId: hidden,
      scopeId: 'private-scope',
      projection: { ...metadata.projection!, parentIssueNumber: 456 },
    });
    for (const [id, scopeId] of [
      [archived, 'scope'],
      [hiddenArchived, 'private-scope'],
    ] as const) {
      shared.store.insertCrewRun({
        ...run,
        id,
        state: 'done',
        updatedAt: '2025-12-30T00:00:00.000Z',
      });
      shared.store.putSharedRun({ ...metadata, runId: id, scopeId });
    }
    expect((await shared.app.inject('/v1/crew/now')).statusCode).toBe(401);
    expect((await shared.app.inject('/mission-control')).statusCode).toBe(200);
    const unlisted = await shared.app.inject('/mission-control/data?history=true');
    expect(unlisted.json()).toMatchObject({
      buckets: { active: [], historyCount: 0 },
      history: [],
    });
    shared.services.config.missionControlPublicScopes = loadConfig({
      POSTBOX_MISSION_CONTROL_PUBLIC_SCOPES: ' scope, scope ',
    }).missionControlPublicScopes;
    const view = await shared.app.inject(
      '/mission-control/data?projectPath=owner/repo&history=true',
    );
    expect(view.statusCode).toBe(200);
    const snapshot = view.json();
    expect(snapshot.buckets.active).toMatchObject([
      {
        runId,
        sourceKind: 'shared_github',
        github: { issueUrl: 'https://github.com/owner/repo/issues/1' },
      },
    ]);
    expect(snapshot.buckets.historyCount).toBe(1);
    expect(snapshot.history).toMatchObject([{ runId: archived }]);
    expect(view.body).not.toContain('/issues/456');
    expect(view.body).not.toContain(hidden);
    expect(view.body).not.toContain(hiddenArchived);
    expect((await shared.app.inject(`/mission-control/runs/${archived}/board`)).statusCode).toBe(
      200,
    );
    expect((await shared.app.inject(`/mission-control/runs/${hidden}/board`)).statusCode).toBe(404);
    expect(
      (await shared.app.inject(`/mission-control/runs/${hiddenArchived}/board`)).statusCode,
    ).toBe(404);
    const watcher = shared.shared.credentials.find(({ id }) => id === 'contributor')!;
    watcher.scopeIds = ['private-scope'];
    const headers = { authorization: `Bearer ${tokens.contributor}` };
    const scoped = await shared.app.inject({ url: '/mission-control/data?history=true', headers });
    expect(scoped.json()).toMatchObject({
      buckets: { active: [{ runId: hidden }], historyCount: 1 },
      history: [{ runId: hiddenArchived }],
    });
    expect(
      (await shared.app.inject({ url: `/mission-control/runs/${runId}/board`, headers }))
        .statusCode,
    ).toBe(404);
    for (const token of Object.values(tokens)) {
      expect(view.body).not.toContain(token);
      expect(view.body).not.toContain(createHash('sha256').update(token).digest('hex'));
    }
  } finally {
    await shared.close();
  }
});

it('shows scoped contributor and task labels and distinguishes two testing activities safely', async () => {
  const shared = await coordinationHarness('memory');
  try {
    const next = shared.publishFixtureWork('parallel');
    const invitations = await shared.inbox('a', 'worker');
    for (const [taskId, summary] of [
      [shared.ids.a, 'Running unit tests'],
      [next, 'Running integration tests'],
    ] as const) {
      const claimed = await shared.claim(
        'a',
        invitations.find((invite) => invite.taskId === taskId)!,
        'claim-' + taskId,
      );
      expect(claimed.status).toBe(200);
      const assignment = claimed.body as unknown as Assignment;
      expect(
        (
          await shared.request(
            'lease_renew',
            {
              ...renewal(assignment, 'progress-' + taskId),
              progressSequence: 1,
              progressDigest: hash(summary),
              phase: 'testing',
              summary,
            },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
    }
    const run = shared.store.getCrewRun(tenant, shared.runId)!;
    shared.store.updateCrewRun({ ...run, brief: 'Release the dashboard' });
    const metadata = shared.store.getSharedRun(tenant, run.id)!;
    metadata.taskLabels[shared.ids.a]!.title = 'Render the dashboard';
    metadata.taskLabels[next]!.title = 'Verify the repository view';
    metadata.taskLabels[shared.ids.b]!.title = 'Edit /home/private/file.ts with unlabelled-secret';
    metadata.taskLabels[shared.ids.integration]!.title = 'Audit ' + hash(tokens.operator);
    shared.store.putSharedRun(metadata);

    const headers = { authorization: `Bearer ${tokens.operator}` };
    const scoped = await shared.app.inject({ url: '/mission-control/data', headers });
    const activities = ['Running unit tests', 'Running integration tests'].map((summary) =>
      expect.objectContaining({ pulse: expect.objectContaining({ phase: 'testing', summary }) }),
    );
    expect(scoped.json().contributorPool).toContainEqual(
      expect.objectContaining({
        userId: 'user-a',
        hostLabel: 'host-a',
        activeAssignments: expect.arrayContaining(activities),
      }),
    );
    const board = await shared.app.inject({
      url: `/mission-control/runs/${run.id}/board`,
      headers,
    });
    expect(board.json()).toMatchObject({ title: 'Release the dashboard' });
    expect(board.json().tasks.map(({ title }: { title: string }) => title)).toEqual(
      expect.arrayContaining(['Render the dashboard', 'Verify the repository view']),
    );
    for (const result of [scoped, board])
      for (const canary of ['/home/private', 'unlabelled-secret', hash(tokens.operator)])
        expect(result.body).not.toContain(canary);
    metadata.taskLabels[shared.ids.integration]!.title = 'Audit ' + tokens.operator;
    shared.store.putSharedRun(metadata);
    const withShortToken = await shared.app.inject({ url: '/mission-control/data', headers });
    expect(withShortToken.body).not.toContain(tokens.operator);
    shared.services.config.missionControlPublicScopes = ['scope'];
    const published = await shared.app.inject('/mission-control/data');
    expect(published.json().contributorPool).toContainEqual(
      expect.objectContaining({
        activeAssignments: expect.arrayContaining(activities),
      }),
    );
  } finally {
    await shared.close();
  }
});
