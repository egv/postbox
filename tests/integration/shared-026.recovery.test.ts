import { e2eHarness } from '../helpers/shared-026.e2e';
import { describe, expect, it, vi } from 'vitest';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import { runnerHarness, mcpProfile } from '../helpers/shared-026.runner';
import { coordinationHarness, type Assignment } from '../helpers/shared-026.coordination';
import { tenant, envelope, hash, grantInput, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s S7 reconnect safety', (kind) => {
  describe.each(['http', 'mcp'] as const)('%s A3 notice consumer boundary', (mode) => {
    it.each([
      'notice-missing-blocker',
      'notice-bad-blocker',
      'notice-cross-kind',
      'notice-foreign-affected',
      'notice-foreign-run',
      'notice-foreign-scope',
      'notice-stale-planning',
    ] as const)(
      'never guesses context or starts a provider under %s',
      async (replacement) => {
        const h = await e2eHarness(kind, mode === 'mcp');
        let planner: SharedRunner | undefined;
        try {
          await h.bootstrap();
          expect((await h.admit()).first.status).toBe(200);
          const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
          config.profiles = config.profiles.filter((p) => p.role === 'planner');
          const client = mode === 'mcp' ? await h.bridge(h.configs.a!) : undefined;
          planner = new SharedRunner(config, {
            now: () => h.clock.now().getTime(),
            ...(client ? { mcpClient: client } : {}),
          });
          await planner.step();
          await planner.settle();
          await planner.step();
          const run = h.store.listSharedRuns(tenant)[0]!;
          const task = h.store.listTasks(run.runId).find((t) => run.taskLabels[t.id]!.key === 'a')!;
          const response = await h.rpc('change_request', {
            ...envelope('untrusted-notice'),
            runId: run.runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Ordinary repeated human wording',
              affectedTaskIds: [task.id],
              evidenceDigest: hash('real current request'),
            },
          });
          expect(response.status).toBe(200);
          h.transportFaults.responseTransport = mode;
          const originalGet = h.transportFaults.responseBodies.get.bind(
            h.transportFaults.responseBodies,
          );
          h.transportFaults.responseBodies.get = (operation) =>
            operation === 'inbox' ? replacement : originalGet(operation);
          const before = {
            revision: h.store.getCrewRevision(tenant, run.runId),
            records: structuredClone(h.store.listCrewRecords(tenant, run.runId)),
          };
          for (let turn = 0; turn < 2; turn++) {
            await planner.step().catch(() => {});
            await planner.settle();
          }
          expect(planner.events.filter((e) => e.event === 'provider_started')).toHaveLength(1);
          expect(h.store.getCrewRevision(tenant, run.runId)).toBe(before.revision);
          expect(h.store.listCrewRecords(tenant, run.runId)).toEqual(before.records);
          h.transportFaults.responseBodies.get = originalGet;
          for (let turn = 0; turn < 5; turn++) {
            await planner.step();
            await planner.settle();
          }
          expect(planner.events.filter((e) => e.event === 'provider_started')).toHaveLength(2);
          expect(
            h.store.listCrewRecords(tenant, run.runId).filter((r) => r.kind === 'amendment'),
          ).toHaveLength(1);
          if (process.env.POSTBOX_S7_CONTEXT_EVIDENCE)
            await appendFile(
              process.env.POSTBOX_S7_CONTEXT_EVIDENCE,
              JSON.stringify({
                kind,
                mode,
                replacement,
                runId: run.runId,
                requestId: response.body.requestId,
                events: planner.events,
                trace: h.trace,
                root: h.root,
              }) + '\n',
            );
        } finally {
          await planner?.stop();
          await h.close();
        }
      },
      20000,
    );
  });
  describe.each(['http', 'mcp'] as const)('%s retained request identity', (mode) => {
    it.each([
      [1, false],
      [2, false],
      [2, true],
    ] as const)(
      'dispatches %i distinct requests even with identical human reasons and identical Blockers=%s',
      async (count, identical) => {
        const h = await e2eHarness(kind, mode === 'mcp');
        let planner: SharedRunner | undefined;
        try {
          await h.bootstrap();
          expect((await h.admit()).first.status).toBe(200);
          const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
          config.profiles = config.profiles.filter((p) => p.role === 'planner');
          // Each actual fake planner invocation proposes its own distinct prerequisites.
          // The suffix comes from the real notice-derived private provider context.
          const provider = config.profiles[0]!.args[0]!;
          await writeFile(
            provider,
            (await readFile(provider, 'utf8'))
              .replaceAll(
                "'design-prerequisite'",
                "('design-prerequisite-' + context.change.requestId)",
              )
              .replaceAll(
                "'implementation-prerequisite'",
                "('implementation-prerequisite-' + context.change.requestId)",
              ),
          );
          const client = mode === 'mcp' ? await h.bridge(h.configs.a!) : undefined;
          planner = new SharedRunner(config, {
            now: () => h.clock.now().getTime(),
            ...(client ? { mcpClient: client } : {}),
          });
          await planner.step();
          await planner.settle();
          await planner.step();
          const run = h.store.listSharedRuns(tenant)[0]!;
          expect(run.planningState).toBe('planned');
          const tasks = h.store.listTasks(run.runId),
            requests: Record<string, unknown>[] = [];
          for (const key of ['a', 'b'].slice(0, count)) {
            const selected = identical ? 'a' : key;
            const task = tasks.find((t) => run.taskLabels[t.id]!.key === selected)!;
            const response = await h.rpc('change_request', {
              ...envelope('distinct-request-' + key),
              runId: run.runId,
              blocker: {
                classification: 'in_scope_prerequisite',
                reason: 'Missing shared prerequisite',
                affectedTaskIds: [task.id],
                evidenceDigest: hash('distinct-evidence-' + selected),
              },
            });
            expect(response.status).toBe(200);
            requests.push(response.body);
          }
          let expectedAmendments = count;
          if (identical) {
            const session = planner.events.find((e) => e.event === 'registered')!;
            const input = {
              contractVersion: '1.0',
              correlationId: 'identical-notices',
              scopeId: 'scope',
              sessionId: session.sessionId,
              generation: session.generation,
              role: 'planner',
              limit: 100,
              waitMs: 0,
            };
            const inbox = client
              ? (JSON.parse(
                  (
                    (await client.callTool({ name: 'postbox_shared_inbox', arguments: input }))
                      .content as Array<{ text: string }>
                  )[0]!.text,
                ) as Record<string, unknown>)
              : (await h.rpc('inbox', input, tokens.contributor)).body;
            const notices = (inbox.deliveries as Array<Record<string, unknown>>).filter(
              (n) => n.kind === 'change_request',
            );
            expect(notices).toHaveLength(2);
            expect(new Set(notices.map((n) => n.changeRequestId)).size).toBe(2);
            expect(notices[0]!.blocker).toEqual(notices[1]!.blocker);
            // Identical affected sets overlap: the existing authority fence requires an
            // explicit decision before either request can amend that task.
            const status = await h.rpc('status', {
              contractVersion: '1.0',
              correlationId: 'overlap-decision',
              runId: run.runId,
            });
            expect(
              (
                await h.rpc('change_decide', {
                  ...envelope('resolve-overlap'),
                  runId: run.runId,
                  changeRequestId: requests[1]!.requestId,
                  expectedRevision: status.body.revision,
                  decision: 'declined',
                  reason: 'Explicitly settle overlapping duplicate proposal',
                })
              ).status,
            ).toBe(200);
            expectedAmendments = 1;
          }
          for (let turn = 0; turn < 5; turn++) {
            await planner.step();
            await planner.settle();
          }
          const amendments = h.store
            .listCrewRecords(tenant, run.runId)
            .filter((r) => r.kind === 'amendment');
          if (process.env.POSTBOX_S7_CONTEXT_EVIDENCE)
            await appendFile(
              process.env.POSTBOX_S7_CONTEXT_EVIDENCE,
              JSON.stringify({
                kind,
                mode,
                count,
                identical,
                requests,
                amendments,
                events: planner.events,
                trace: h.trace,
                fixtureRoot: h.root,
              }) + '\n',
            );
          expect(amendments).toHaveLength(expectedAmendments);
          expect(planner.events.filter((e) => e.event === 'provider_started')).toHaveLength(
            expectedAmendments + 1,
          );
          expect(planner.events.filter((e) => e.event === 'change_context_unavailable')).toEqual(
            [],
          );
          expect(h.store.listTasks(run.runId)).toHaveLength(3 + 2 * expectedAmendments);
          expect(
            h.store.listCrewRecords(tenant, run.runId).filter((r) => r.kind === 'request'),
          ).toHaveLength(count);
        } finally {
          await planner?.stop();
          await h.close();
        }
      },
      20000,
    );
  });
  describe.each(['http', 'mcp'] as const)('%s released outcome continuation', (mode) => {
    it.each([
      [0, 'healthy'],
      [1, 'healthy'],
      [2, 'healthy'],
      [3, 'healthy'],
      [2, 'stop'],
      [2, 'expired-session'],
      [2, 'revoked-grant'],
      [2, 'lost-change-response'],
    ] as const)(
      'resumes the exact acknowledgement after %i committed response losses under %s control',
      async (loss, boundary) => {
        const h = await e2eHarness(kind, mode === 'mcp', false, false, true);
        let planner: SharedRunner | undefined, worker: SharedRunner | undefined;
        try {
          await h.bootstrap();
          expect((await h.admit()).first.status).toBe(200);
          const config = JSON.parse(await readFile(h.configs.a!, 'utf8')) as RunnerConfiguration;
          const client = mode === 'mcp' ? await h.bridge(h.configs.a!) : undefined;
          const options = {
            now: () => h.clock.now().getTime(),
            ...(client ? { mcpClient: client } : {}),
          };
          planner = new SharedRunner(
            { ...config, profiles: config.profiles.filter((p) => p.role === 'planner') },
            options,
          );
          await planner.step();
          await planner.settle();
          await planner.step();
          await planner.settle();
          const run = h.store.listSharedRuns(tenant)[0]!;
          expect(run.planningState).toBe('planned');
          expect(
            (await h.rpc('reconcile', { ...envelope('ack-project'), runId: run.runId })).status,
          ).toBe(200);
          worker = new SharedRunner(
            {
              ...config,
              agentId: 'released-outcome-worker',
              maxConcurrent: 2,
              profiles: config.profiles.filter((p) => p.role === 'worker'),
              workspaces: config.workspaces.filter((w) => w.id === 'workspace-a'),
            },
            options,
          );
          let lost = 0,
            lostChanges = 0;
          const originalDelete = h.transportFaults.dropResponses.delete.bind(
            h.transportFaults.dropResponses,
          );
          h.transportFaults.dropResponses.delete = (operation) => {
            if (operation === 'inbox_ack' && lost < loss) {
              lost++;
              return true;
            }
            if (
              operation === 'change_request' &&
              boundary === 'lost-change-response' &&
              lostChanges < 2
            ) {
              lostChanges++;
              return true;
            }
            return originalDelete(operation);
          };
          const start = h.trace.length;
          await worker.step();
          await worker.settle();
          const beforeHealthy = h.store
            .listCrewRecords(tenant, run.runId)
            .filter((r) => r.kind === 'request').length;
          if (loss >= 2) {
            expect(beforeHealthy).toBe(0);
            expect(worker.events).toContainEqual(
              expect.objectContaining({ event: 'report_unknown_or_rejected', code: 'UNKNOWN' }),
            );
          }
          const fenced = ['stop', 'expired-session', 'revoked-grant'].includes(boundary);
          if (boundary === 'stop') await worker.stop();
          if (boundary === 'expired-session') h.clock.advanceMs(61000);
          if (boundary === 'revoked-grant') {
            const current = h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
            expect(
              (
                await h.rpc(
                  'grant_put',
                  {
                    ...grantInput('revoke-continuation'),
                    expectedRevision: current.revision,
                    roles: current.roles,
                    capabilities: current.capabilities,
                    workspaces: current.workspaces,
                    enabled: false,
                  },
                  tokens.contributor,
                )
              ).status,
            ).toBe(200);
          }
          for (let turn = 0; turn < 5; turn++) {
            if (boundary === 'revoked-grant') await worker.step().catch(() => {});
            else await worker.step();
            await worker.settle();
          }
          const outcomes = h.store.getSharedRun(tenant, run.runId)!.coordination!.outcomes;
          const requests = h.store
            .listCrewRecords(tenant, run.runId)
            .filter((r) => r.kind === 'request');
          const trace = h.trace
            .slice(start)
            .filter((e) => ['outcome', 'inbox_ack', 'change_request'].includes(e.operation));
          if (process.env.POSTBOX_S7_CONTINUATION_EVIDENCE)
            await appendFile(
              process.env.POSTBOX_S7_CONTINUATION_EVIDENCE,
              JSON.stringify({
                kind,
                mode,
                loss,
                boundary,
                lost,
                lostChanges,
                beforeHealthy,
                outcomes,
                requests,
                trace,
                events: worker.events,
                fixtureRoot: h.root,
              }) + '\n',
            );
          expect(outcomes).toHaveLength(1);
          expect(outcomes[0]!.outcome).toBe('failed');
          expect(lost).toBe(loss);
          expect(worker.events.filter((e) => e.event === 'provider_started')).toHaveLength(1);
          expect(trace.filter((e) => e.operation === 'outcome')).toHaveLength(1);
          if (fenced) {
            expect(requests).toHaveLength(0);
            expect(trace.filter((e) => e.operation === 'change_request')).toHaveLength(0);
            expect(
              worker.events.some((e) => e.event === 'reported' && e.operation === 'change_request'),
            ).toBe(false);
            return;
          }
          expect(requests).toHaveLength(1);
          expect(worker.events.filter((e) => e.event === 'registered')).toHaveLength(1);
          const firstAck = trace.find((e) => e.operation === 'inbox_ack')!;
          const acknowledgements = trace.filter(
            (e) => e.operation === 'inbox_ack' && e.requestId === firstAck.requestId,
          );
          expect(acknowledgements).toHaveLength(loss + 1);
          expect(new Set(acknowledgements.map((e) => e.requestDigest)).size).toBe(1);
          expect(new Set(acknowledgements.map((e) => e.requestId)).size).toBe(1);
          const requestCalls = trace.filter((e) => e.operation === 'change_request');
          expect(requestCalls).toHaveLength(lostChanges + 1);
          expect(new Set(requestCalls.map((e) => e.requestDigest)).size).toBe(1);
          expect(new Set(requestCalls.map((e) => e.requestId)).size).toBe(1);
          expect(trace.findIndex((e) => e.operation === 'outcome')).toBeLessThan(
            trace.findIndex((e) => e.operation === 'inbox_ack'),
          );
          expect(trace.findIndex((e) => e.operation === 'inbox_ack')).toBeLessThan(
            trace.findIndex((e) => e.operation === 'change_request'),
          );
        } finally {
          await worker?.stop();
          await planner?.stop();
          await h.close();
        }
      },
      20000,
    );
  });
  it('background observation quarantines expired processes without admitting timeout as cessation', async () => {
    const h = await coordinationHarness(kind);
    try {
      const assignment = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      h.clock.advanceMs(61000);
      await h.services.shared!.webhooks.runOnce();
      const run = h.store.getSharedRun(tenant, h.runId)!;
      expect(
        run.coordination!.assignments.find((a) => a.assignmentId === assignment.assignmentId)!
          .state,
      ).toBe('suspect');
      expect(run.coordination!.quarantines).toContainEqual(
        expect.objectContaining({
          assignmentId: assignment.assignmentId,
          workspaceId: assignment.workspaceId,
        }),
      );
      expect(h.store.getSharedSession(tenant, assignment.sessionId)!.status).toBe('suspect');
      expect(h.store.getTask(tenant, assignment.taskId!)!.state).toBe('claimed');
      expect(run.coordination!.recoveries).toEqual([]);
    } finally {
      await h.close();
    }
  });
  it.each(['http', 'mcp'] as const)(
    '%s supervisor settles its real old child, registers a fresh generation and catches up after expiry',
    async (mode) => {
      const h = await runnerHarness(kind);
      let client: Client | undefined, runner: SharedRunner | undefined;
      try {
        if (mode === 'mcp') await mcpProfile(h);
        h.config.profiles[0]!.args.push('delay');
        if (mode === 'mcp') {
          const file = join(h.root, 'reconnect-bridge.json');
          await writeFile(file, JSON.stringify(h.config), { mode: 0o600 });
          client = new Client({ name: 'S7-real-production-bridge', version: '1.0' });
          await client.connect(
            new StdioClientTransport({
              command: process.execPath,
              args: ['--import', 'tsx', 'src/cli/shared-mcp.ts', '--config', file],
              cwd: process.cwd(),
              env: { PATH: process.env.PATH ?? '', TSX_DISABLE_CACHE: '1' },
              stderr: 'pipe',
            }),
          );
        }
        runner = new SharedRunner(h.config, {
          now: () => h.clock.now().getTime(),
          ...(client ? { mcpClient: client } : {}),
        });
        await runner.step();
        const old = h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!;
        // step() returns after claim. Cold MCP status validation and provider startup
        // can exceed waitFor's default second before the child writes its report.
        const report = await vi.waitFor(() => h.reportData(), { timeout: 5000, interval: 20 });
        expect(report).toMatchObject({
          pid: expect.any(Number),
          context: {
            assignment: {
              assignmentId: old.assignmentId,
              processInstanceId: old.processInstanceId,
            },
          },
        });
        expect(runner.events).toContainEqual(
          expect.objectContaining({
            event: 'provider_started',
            assignmentId: old.assignmentId,
            pid: report.pid,
          }),
        );
        h.clock.advanceMs(61000);
        await expect(runner.step()).resolves.toBeUndefined();
        await runner.step();
        const registrations = runner.events.filter((e) => e.event === 'registered');
        expect(registrations).toHaveLength(2);
        expect(Number(registrations[1]!.generation)).toBeGreaterThan(
          Number(registrations[0]!.generation),
        );
        expect(runner.events).toContainEqual(
          expect.objectContaining({
            event: 'cancelled',
            assignmentId: old.assignmentId,
            confirmed: true,
          }),
        );
        const state = h.store.getSharedRun(tenant, h.runId)!;
        expect(
          state.coordination!.assignments.find((a) => a.assignmentId === old.assignmentId)!.state,
        ).toBe('suspect');
        expect(state.coordination!.outcomes).toEqual([]);
        expect(state.coordination!.recoveries).toEqual([]);
      } finally {
        await runner?.stop();
        await client?.close();
        await h.close();
      }
    },
    15000,
  );
  it.each(
    kind === 'sqlite'
      ? ([
          [false, false],
          [true, false],
          [false, true],
          [true, true],
        ] as const)
      : ([
          [false, false],
          [true, false],
        ] as const),
  )(
    'actual scope-only supervisors autonomously release, discover, amend and independently review two prerequisites reversed=%s standalone=%s',
    async (reverse, standalone) => {
      const h = await e2eHarness(kind, reverse, standalone, true, true);
      try {
        await h.bootstrap();
        h.transportFaults.dropResponses.add('change_request');
        h.transportFaults.dropResponses.add('change_amend');
        await h.start('a');
        await h.start('b');
        await vi.waitFor(
          () =>
            expect(h.trace.some((e) => e.operation === 'change_request' && e.status === 200)).toBe(
              true,
            ),
          { timeout: 10000, interval: 20 },
        );
        await vi.waitFor(
          () => expect(h.store.listSharedRuns(tenant)[0]!.planningState).toBe('complete'),
          { timeout: 20000, interval: 20 },
        );
        const run = h.store.listSharedRuns(tenant)[0]!,
          tasks = h.store.listTasks(run.runId);
        expect(tasks).toHaveLength(5);
        expect(tasks.every((t) => t.state === 'completed')).toBe(true);
        const original = tasks.find((t) => run.taskLabels[t.id]!.key === 'a')!;
        expect(original.attempt).toBe(1);
        for (const key of ['design-prerequisite', 'implementation-prerequisite']) {
          const task = tasks.find((t) => run.taskLabels[t.id]!.key === key)!;
          expect(
            h.store
              .listReviewsForTask(task.id)
              .some((r) => r.attempt === task.attempt && r.decision === 'SHIP'),
          ).toBe(true);
        }
        expect(
          h.store.listCrewRecords(tenant, run.runId).filter((r) => r.kind === 'request'),
        ).toHaveLength(1);
        expect(
          h.store.listCrewRecords(tenant, run.runId).filter((r) => r.kind === 'amendment'),
        ).toHaveLength(1);
        expect(h.spawner.requests).toHaveLength(0);
      } finally {
        await h.close();
      }
    },
    35000,
  );
  it('actual coordinator supervisor takeover catches up to the existing graph without replanning accepted work', async () => {
    const h = await e2eHarness(kind, false, false, true);
    const finalReview = h.hold('b', 'reviewer', 'Integrate', 0);
    try {
      await h.bootstrap();
      await h.start('a');
      await h.start('b');
      await vi.waitFor(() => expect(finalReview.observations).toHaveLength(1), {
        timeout: 15000,
        interval: 20,
      });
      const run = h.store.listSharedRuns(tenant)[0]!,
        tasks = h.store.listTasks(run.runId),
        oldReviews = tasks.flatMap((t) => h.store.listReviewsForTask(t.id));
      const stopped = await h.stop('a');
      const status = await h.rpc('status', {
        contractVersion: '1.0',
        correlationId: 'verified-supervisor-stop-status',
        runId: run.runId,
      });
      const lease = (status.body.leases as Array<Record<string, unknown>>).find(
        (a) => a.kind === 'planning' && a.state === 'active',
      )!;
      const recovered = await h.pair('recover', {
        ...envelope('verified-coordinator-takeover'),
        runId: run.runId,
        expectedRevision: status.body.revision,
        assignmentId: lease.assignmentId,
        expectedLeaseRevision: lease.leaseRevision,
        proofKind: 'verified_stop',
        proofEvidenceDigest: hash(JSON.stringify(stopped.events)),
        note: 'Observed this owned supervisor stop and settle its actual fake children',
      });
      expect(recovered.first.status).toBe(200);
      expect(recovered.second.isError).toBe(false);
      const replacement = await h.start('a');
      await vi.waitFor(
        () => expect(h.store.getSharedRun(tenant, run.runId)!.planningState).toBe('planned'),
        { timeout: 5000, interval: 20 },
      );
      expect(h.store.listTasks(run.runId)).toEqual(tasks);
      expect(tasks.flatMap((t) => h.store.listReviewsForTask(t.id))).toEqual(oldReviews);
      expect(replacement.events.some((e) => e.event === 'reported' && e.operation === 'plan')).toBe(
        false,
      );
      finalReview.release.resolve();
      await vi.waitFor(
        () => expect(h.store.getSharedRun(tenant, run.runId)!.planningState).toBe('complete'),
        { timeout: 10000, interval: 20 },
      );
      expect(h.store.listTasks(run.runId)).toHaveLength(3);
      expect(
        h.store
          .getSharedRun(tenant, run.runId)!
          .coordination!.assignments.filter((a) => a.kind === 'planning'),
      ).toHaveLength(2);
    } finally {
      finalReview.release.resolve();
      await h.close();
    }
  }, 35000);
});
