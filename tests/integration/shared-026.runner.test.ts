import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { readFile, writeFile, chmod, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SharedRunner,
  validateRunnerConfiguration,
  collectSourceManifest,
} from '../../src/adapters/shared-runner';
import {
  runnerHarness,
  mcpProfile,
  coordinatorProxy,
  gatedRunnerClaim,
  fenceRunnerAssignment,
} from '../helpers/shared-026.runner';
import { canonicalCrewPayload } from '../../src/store/store';
import { tenant, hash } from '../helpers/shared-026';
import type { SharedPlannerProposal } from '../../src/domain/shared';

describe('sandbox planner proposal forwarding', () => {
  function fakePlanner(operation: 'plan' | 'change_amend', proposal: unknown) {
    const root = '/tmp/planner-forwarding';
    const provider = vi.fn(async () => JSON.stringify(proposal));
    const runner = new SharedRunner({
      coordinatorUrl: 'http://127.0.0.1',
      credentialFile: join(root, 'credential'),
      scopeId: 'scope',
      hostId: 'host',
      agentId: 'agent',
      maxConcurrent: 1,
      workspaces: [{ id: 'workspace', root, repositoryId: '20', isolation: 'isolated' }],
      profiles: [
        {
          role: 'planner',
          provider: 'fake',
          transport: 'cli',
          executable: process.execPath,
          args: [],
          allowedEnvKeys: [],
        },
      ],
      acceptedDesignReceiptId: 'design',
      artifactOrigins: [],
    });
    const job: Parameters<SharedRunner['reportResult']>[0] = {
      invitation: {
        messageId: 'invitation',
        correlationId: 'correlation',
        scopeId: 'scope',
        runId: 'run',
        kind: 'planning',
      },
      assignment: {
        assignmentId: 'assignment',
        kind: 'planning',
        runId: 'run',
        planningAttempt: 2,
        memberId: 'member',
        sessionId: 'session',
        generation: 3,
        workspaceId: 'workspace',
        leaseExpiresAt: '2027-01-01T00:00:00.000Z',
        token: 'runner-token',
        leaseRevision: 0,
        processInstanceId: 'process',
        progressSequence: 0,
        renewBy: '2027-01-01T00:00:00.000Z',
        noProgressDeadlineAt: '2027-01-01T00:00:00.000Z',
        continuousDeadlineAt: '2027-01-01T00:00:00.000Z',
        context: 'Propose implementation tasks',
        artifacts: [],
        designAuthorization: {
          receiptId: 'design',
          manifestDigest: 'a'.repeat(64),
          registryRevision: 4,
          scopeId: 'scope',
          runId: 'run',
          designRunId: 'design-run',
          designTaskId: 'design-task',
          designTaskAttempt: 0,
          reviewerMemberId: 'reviewer',
          decision: 'SHIP',
        },
      },
      ...(operation === 'change_amend'
        ? { change: { requestId: 'change', affectedTaskIds: ['affected'], blocker: {} } }
        : {}),
      profile: runner.config.profiles[0]!,
      workspace: runner.config.workspaces[0]!,
      starting: false,
      live: false,
      waiting: false,
      fenced: false,
      done: false,
      acknowledged: true,
      renewSequence: 0,
      controller: new AbortController(),
    };
    // Exercise provider JSON validation and request conversion without a coordinator listener.
    const call = vi
      .spyOn(runner as unknown as { call: SharedRunner['call'] }, 'call')
      .mockImplementation(async (name) => {
        if (name === 'status') return { revision: 7 };
        if (name === operation) return { runId: 'run' };
        throw new Error('Unexpected coordinator operation: ' + name);
      });
    return {
      runner,
      provider,
      call,
      execute: async () => runner['reportResult'](job, JSON.parse(await provider())),
      close: () => runner.stop(),
    };
  }

  const legacy: SharedPlannerProposal = {
    tasks: [
      {
        key: 'build',
        title: 'Build',
        description: 'Implement the API',
        dependsOn: [],
        substantial: true,
        integration: false,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      },
      {
        key: 'integrate',
        title: 'Integrate',
        description: 'Integrate the API',
        dependsOn: ['build'],
        substantial: true,
        integration: true,
        role: 'worker',
        capabilities: ['typescript'],
        reviewCapabilities: ['typescript'],
      },
    ],
  };
  const declarations = {
    territory: ['src/api/**', 'tests/api/**'],
    contracts: ['api-v1'],
    peerRelations: [
      {
        kind: 'shared_contract' as const,
        targetRunId: 'peer-run',
        taskKeys: ['build'],
        upstreamTaskId: 'peer-task',
        gitMode: 'wait_only' as const,
        reason: 'Share the API shape',
        territory: ['src/api/types.ts'],
        contracts: ['api-v1'],
      },
    ],
  };

  for (const operation of ['plan', 'change_amend'] as const) {
    for (const fields of ['populated', 'empty', 'omitted'] as const) {
      it(`${operation}: fake provider forwards ${fields} declarations and retains runner authority`, async () => {
        const proposal: SharedPlannerProposal =
          fields === 'omitted'
            ? structuredClone(legacy)
            : {
                tasks: legacy.tasks.map((task) => ({
                  ...task,
                  territory: [task.key === 'build' ? 'src/api/**' : 'tests/api/**'],
                })),
                ...(fields === 'empty'
                  ? { territory: [], contracts: [], peerRelations: [] }
                  : declarations),
              };
        const h = fakePlanner(operation, proposal);
        try {
          await h.execute();
          expect(h.provider).toHaveBeenCalledOnce();
          const requests = h.call.mock.calls.filter(([name]) => name === operation);
          expect(requests).toHaveLength(1);
          expect(requests[0]![1]).toStrictEqual({
            contractVersion: '1.0',
            correlationId: 'correlation',
            requestId: expect.stringMatching(/^[a-f0-9]{64}$/),
            runId: 'run',
            sessionId: 'session',
            generation: 3,
            assignmentId: 'assignment',
            token: 'runner-token',
            processInstanceId: 'process',
            planningAttempt: 2,
            expectedRevision: 7,
            designManifestDigest: 'a'.repeat(64),
            designReviewReceiptId: 'design',
            expectedDesignRegistryRevision: 4,
            ...(fields === 'omitted'
              ? {}
              : {
                  territory: proposal.territory,
                  contracts: proposal.contracts,
                  peerRelations: proposal.peerRelations,
                }),
            ...(operation === 'plan'
              ? { tasks: proposal.tasks }
              : {
                  changeRequestId: 'change',
                  newTasks: proposal.tasks,
                  addDependencies: [{ taskId: 'affected', dependsOn: ['integrate'] }],
                }),
          });
          expect(h.runner.events).toContainEqual(
            expect.objectContaining({ event: 'reported', operation }),
          );
        } finally {
          await h.close();
        }
      });
    }

    it(`${operation}: fake provider cannot supply execution authority alongside declarations`, async () => {
      const h = fakePlanner(operation, {
        ...legacy,
        ...declarations,
        runId: 'provider-run',
        token: 'provider-token',
        planningAttempt: 99,
        expectedRevision: 99,
        designManifestDigest: 'f'.repeat(64),
      });
      try {
        await expect(h.execute()).rejects.toThrow('invalid PlannerProposal');
        expect(h.call.mock.calls.filter(([name]) => name === operation)).toEqual([]);
      } finally {
        await h.close();
      }
    });
  }
});

describe('S4 actual configured runner boundary', () => {
  for (const kind of ['memory', 'sqlite'] as const)
    it(`${kind}: scope-only runner discovers retained work and executes one real child, reports and acks`, async () => {
      const h = await runnerHarness(kind);
      const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
      try {
        process.env.UNRELATED_RUNNER_SECRET = 'must-stay-private';
        await runner.step();
        await runner.settle();
        await runner.step();
        await runner.settle();
        const report = await h.reportData();
        expect(
          h.store
            .listSharedSessions(tenant, 'scope')
            .find(
              (s) =>
                s.sessionId ===
                h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!.sessionId,
            )!.capabilities,
        ).toEqual(['typescript']);
        expect(report.cwd).toBe(h.workspaceRoot);
        expect(
          Object.keys(report.env as Record<string, string>).filter(
            (key) => key !== '__CF_USER_TEXT_ENCODING',
          ),
        ).toEqual([]);
        expect(JSON.stringify(report.context)).not.toContain('fake-contributor');
        expect(JSON.stringify(report.context)).not.toContain('token');
        const run = h.store.getSharedRun(tenant, h.runId)!;
        expect(run.coordination!.assignments.filter((a) => a.kind === 'work')).toHaveLength(1);
        expect(run.coordination!.outcomes).toHaveLength(1);
        expect(run.coordination!.outcomes[0]!.outcome).toBe('completed');
        expect(h.store.getTask(tenant, h.ids.a)!.state).toBe('completed');
        expect(h.spawner.requests).toHaveLength(0);
        expect(runner.events.some((e) => e.event === 'acknowledged')).toBe(true);
        expect(report.context).toMatchObject({
          role: 'worker',
          assignment: { runId: h.runId, taskId: h.ids.a, attempt: 0, requiredChecks: ['test'] },
        });
      } finally {
        delete process.env.UNRELATED_RUNNER_SECRET;
        await runner.stop();
        await h.close();
      }
    });
  it('strict config rejects injected IDs, planner digest, duplicate roles and unsafe paths before spawn', async () => {
    const h = await runnerHarness();
    try {
      expect(() => validateRunnerConfiguration({ ...h.config, runId: 'injected' })).toThrow();
      expect(() =>
        validateRunnerConfiguration({ ...h.config, designManifestDigest: 'a'.repeat(64) }),
      ).toThrow();
      expect(() =>
        validateRunnerConfiguration({
          ...h.config,
          profiles: [h.config.profiles[0], h.config.profiles[0]],
        }),
      ).toThrow();
      expect(() =>
        validateRunnerConfiguration({
          ...h.config,
          workspaces: [h.config.workspaces[0], { ...h.config.workspaces[0], id: 'duplicate-root' }],
        }),
      ).toThrow(/workspace|root/i);
      await chmod(h.credentialFile, 0o644);
      const runner = new SharedRunner(h.config);
      await expect(runner.step()).rejects.toThrow(/credential/i);
      await runner.stop();
      await chmod(h.credentialFile, 0o600);
      const link = join(h.root, 'link');
      await symlink(h.workspaceRoot, link);
      const escaped = new SharedRunner({
        ...h.config,
        workspaces: [{ ...h.config.workspaces[0], root: link }],
      });
      await expect(escaped.step()).rejects.toThrow(/canonical|symlink/i);
      await escaped.stop();
    } finally {
      await h.close();
    }
  });
  it('collector verifies actual files and complete git delta rather than provider metadata', async () => {
    const h = await runnerHarness();
    try {
      const manifest = await collectSourceManifest(h.workspaceRoot, '20', h.baseRevision, [
        'src/change.ts',
      ]);
      expect(manifest.files).toEqual([
        { path: 'src/change.ts', mode: 'file', digest: hash('export const safe = true;\n') },
      ]);
      await writeFile(join(h.workspaceRoot, 'hidden.ts'), 'unlisted');
      await expect(
        collectSourceManifest(h.workspaceRoot, '20', h.baseRevision, ['src/change.ts']),
      ).rejects.toThrow(/unlisted|delta/i);
      await expect(
        collectSourceManifest(h.workspaceRoot, '20', h.baseRevision, ['../credential']),
      ).rejects.toThrow(/path|grant/i);
    } finally {
      await h.close();
    }
  });
  it('nonzero exit records failure with actual child evidence and never invents completion', async () => {
    const h = await runnerHarness();
    h.config.profiles[0]!.args.push('fail');
    const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
    try {
      await runner.step();
      await runner.settle();
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
        outcome: 'failed',
      });
      expect(runner.events).toContainEqual(
        expect.objectContaining({ event: 'provider_exit', exitCode: 7 }),
      );
    } finally {
      await runner.stop();
      await h.close();
    }
  });
  it('shell metacharacters stay literal fixed argv; ungranted source and malformed output are rejected', async () => {
    const h = await runnerHarness();
    const literal = '$(touch SHOULD_NOT_EXIST); issue text';
    h.config.profiles[0]!.args.push(literal);
    await writeFile(h.resultFile, JSON.stringify({ ...h.outcome, sourceDigest: '0'.repeat(64) }));
    const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
    try {
      await runner.step();
      await runner.settle();
      expect((await h.reportData()).args).toContain(literal);
      expect(
        h.store
          .getSharedRun(tenant, h.runId)!
          .coordination!.outcomes.some((o) => o.outcome === 'completed'),
      ).toBe(false);
    } finally {
      await runner.stop();
      await h.close();
    }
  });
  it('job renewal observes a live named child separately from host heartbeat and stops after cancellation', async () => {
    const h = await runnerHarness();
    h.config.profiles[0]!.args.push('delay');
    const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
    try {
      await runner.step();
      await vi.waitFor(async () => expect(await h.reportData()).toBeTruthy());
      const before = h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!;
      for (let period = 0; period < 11; period++) {
        h.clock.advanceMs(19000);
        await runner.step();
      }
      const after = h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!;
      expect(after.leaseRevision).toBeGreaterThanOrEqual(before.leaseRevision + 11);
      expect(after.progressSequence).toBe(0);
      expect(after.processInstanceId).toBe(before.processInstanceId);
      await runner.stop();
      const revision = h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!
        .leaseRevision;
      h.clock.advanceMs(19000);
      await runner.step();
      expect(
        h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!.leaseRevision,
      ).toBe(revision);
      expect(runner.events).toContainEqual(expect.objectContaining({ event: 'provider_exit' }));
    } finally {
      await runner.stop();
      await h.close();
    }
  });
});

describe('S4 actual MCP execution and authenticated coordinator bridge', () => {
  it('scope-only MCP worker uses real fake MCP process and reports through loopback MCP without inherited secrets', async () => {
    const h = await runnerHarness();
    await mcpProfile(h);
    const client = await h.loopbackMcp('fake-contributor');
    const privateConfig = join(h.root, 'mcp-private-config.json');
    await writeFile(privateConfig, JSON.stringify(h.config), { mode: 0o600 });
    const runner = new SharedRunner(JSON.parse(await readFile(privateConfig, 'utf8')), {
      now: () => h.clock.now().getTime(),
      mcpClient: client,
    });
    try {
      process.env.UNRELATED_MCP_SECRET = 'private';
      await runner.step();
      await runner.settle();
      await runner.step();
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
        outcome: 'completed',
      });
      const report = await h.reportData();
      expect((report.env as Record<string, string>).UNRELATED_MCP_SECRET).toBeUndefined();
      expect(JSON.stringify(report.context)).not.toContain('fake-contributor');
      expect(runner.events).toContainEqual(expect.objectContaining({ event: 'acknowledged' }));
    } finally {
      delete process.env.UNRELATED_MCP_SECRET;
      await runner.stop();
      await h.close();
    }
  });
  it('independent scope-only reviewer verifies actual granted source/evidence before real provider decision', async () => {
    const h = await runnerHarness('sqlite');
    const worker = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
    let reviewer: SharedRunner | undefined;
    try {
      await worker.step();
      await worker.settle();
      await writeFile(h.credentialFile, 'fake-other');
      const config = {
        ...h.config,
        hostId: 'host-b',
        agentId: 'agent-b',
        workspaces: [{ ...h.config.workspaces[0]!, id: 'workspace-b' }],
        profiles: [{ ...h.config.profiles[0]!, role: 'reviewer' }],
      };
      await writeFile(
        h.resultFile,
        JSON.stringify({
          decision: 'SHIP',
          feedback: 'Actual source and check evidence inspected',
          sourceDigest: h.outcome.sourceDigest,
          evidenceDigest: hash('independent review'),
        }),
      );
      reviewer = new SharedRunner(config, { now: () => h.clock.now().getTime() });
      await reviewer.step();
      await reviewer.settle();
      await reviewer.step();
      expect(h.store.listReviewsForTask(h.ids.a)).toHaveLength(1);
      expect(h.store.getTask(tenant, h.ids.b)!.state).toBe('ready');
      const bindings = h.store.getSharedRun(tenant, h.runId)!.coordination!.reviewBindings;
      expect(bindings[0]!.reviewerUserId).toBe('user-b');
      expect(reviewer.events).toContainEqual(expect.objectContaining({ event: 'acknowledged' }));
    } finally {
      await reviewer?.stop();
      await worker.stop();
      await h.close();
    }
  });
  it('MCP disconnect leaves assignment uncompleted and unacknowledged, and duplicate delivery never starts a second provider', async () => {
    const h = await runnerHarness();
    await mcpProfile(h);
    h.config.profiles[0]!.args.push('disconnect');
    const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
    try {
      await runner.step();
      await runner.settle();
      await runner.step();
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments).toHaveLength(1);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(0);
      expect(runner.events.filter((e) => e.event === 'claimed')).toHaveLength(1);
      expect(runner.events.some((e) => e.event === 'acknowledged')).toBe(false);
      for (let period = 0; period < 4; period++) {
        h.clock.advanceMs(19000);
        await runner.step();
      }
      expect(runner.events.some((e) => e.event === 'heartbeat')).toBe(true);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]).toMatchObject({
        leaseRevision: 0,
        state: 'suspect',
      });
    } finally {
      await runner.stop();
      await h.close();
    }
  });
  it('unknown committed outcome response retries exact envelope and never repeats provider execution', async () => {
    const h = await runnerHarness();
    const requests: Record<string, unknown>[] = [];
    const proxy = await coordinatorProxy(h, async (path, body, response) => {
      if (path !== '/v1/shared/outcomes') return false;
      requests.push(body);
      const upstream = await fetch(h.baseUrl + path, {
        method: 'POST',
        headers: { authorization: 'Bearer fake-contributor', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (requests.length === 1) {
        await upstream.text();
        response.destroy();
        return true;
      }
      response.writeHead(upstream.status, { 'content-type': 'application/json' });
      response.end(await upstream.text());
      return true;
    });
    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      { now: () => h.clock.now().getTime() },
    );
    try {
      await runner.step();
      await runner.settle();
      await runner.step();
      expect(requests).toHaveLength(2);
      expect(requests[0]).toEqual(requests[1]);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(1);
      expect(runner.events.filter((e) => e.event === 'provider_exit')).toHaveLength(1);
      expect(runner.events.some((e) => e.event === 'acknowledged')).toBe(true);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });
});

describe('S4 trusted planning bootstrap and executable supervisor entrypoint', () => {
  for (const mode of ['cli', 'mcp'] as const)
    it(`${mode}: planner uses real invitation/claim/provider proposal/status and copies only server design authorization into plan`, async () => {
      const h = await runnerHarness('memory', true);
      if (mode === 'mcp') await mcpProfile(h);
      const plans: Record<string, unknown>[] = [];
      // S4 contract-faithful fake planning coordinator. S3/S5 own actual admit/plan/projection acceptance.
      const proxy = await coordinatorProxy(h, async (path, body, response) => {
        if (path !== '/v1/shared/plans') return false;
        plans.push(body);
        const metadata = h.store.getSharedRun(tenant, h.runId)!;
        const assignment = metadata.coordination!.assignments.find(
          (a) => a.assignmentId === body.assignmentId,
        )!;
        expect(body).toMatchObject({
          runId: assignment.runId,
          sessionId: assignment.sessionId,
          generation: assignment.generation,
          processInstanceId: assignment.processInstanceId,
          planningAttempt: assignment.planningAttempt,
          designManifestDigest: assignment.designAuthorization!.manifestDigest,
          designReviewReceiptId: assignment.designAuthorization!.receiptId,
          expectedDesignRegistryRevision: assignment.designAuthorization!.registryRevision,
          tasks: h.proposal.tasks,
        });
        metadata.planningState = 'planned';
        h.store.putSharedRun(metadata);
        const status = await h.request(
          'status',
          {
            contractVersion: '1.0',
            correlationId: 'planning-result',
            runId: h.runId,
            sessionId: body.sessionId,
            generation: body.generation,
          },
          'fake-contributor',
        );
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(status.body));
        return true;
      });
      const runner = new SharedRunner(
        { ...h.config, coordinatorUrl: proxy.url },
        { now: () => h.clock.now().getTime() },
      );
      try {
        await runner.step();
        await runner.settle();
        await runner.step();
        expect(plans).toHaveLength(1);
        expect(runner.events.some((e) => e.event === 'acknowledged')).toBe(true);
        expect(h.spawner.requests).toHaveLength(0);
        const report = await h.reportData();
        expect(report.context).toMatchObject({ role: 'planner' });
        expect(JSON.stringify(report.context)).not.toContain('manifestDigest');
        h.clock.advanceMs(19000);
        await runner.step();
        expect(
          h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!.leaseRevision,
        ).toBe(1);
      } finally {
        await runner.stop();
        await proxy.close();
        await h.close();
      }
    });
  it('provider cannot inject trusted design data; revoked receipt never starts a planner provider', async () => {
    const h = await runnerHarness('sqlite', true);
    await writeFile(
      h.resultFile,
      JSON.stringify({ ...h.proposal, designManifestDigest: 'f'.repeat(64) }),
    );
    const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
    try {
      await runner.step();
      await runner.settle();
      expect(runner.events.some((e) => e.event === 'reported' || e.event === 'acknowledged')).toBe(
        false,
      );
      expect(runner.events.some((e) => e.event === 'provider_result_rejected')).toBe(true);
    } finally {
      await runner.stop();
      await h.close();
    }
    const revoked = await runnerHarness('memory', true);
    revoked.acceptedDesigns[0]!.enabled = false;
    const denied = new SharedRunner(revoked.config, { now: () => revoked.clock.now().getTime() });
    try {
      await denied.step();
      expect(denied.events).toContainEqual(
        expect.objectContaining({ event: 'claim_rejected', code: 'DESIGN_NOT_ACCEPTED' }),
      );
      expect(
        revoked.store.getSharedRun(tenant, revoked.runId)!.coordination!.assignments,
      ).toHaveLength(0);
    } finally {
      await denied.stop();
      await revoked.close();
    }
  });
  it('malformed successful coordinator response cannot manufacture outcome acceptance or acknowledgement', async () => {
    const h = await runnerHarness();
    let reports = 0;
    const proxy = await coordinatorProxy(h, async (path, _body, response) => {
      if (path !== '/v1/shared/outcomes') return false;
      reports++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return true;
    });
    const runner = new SharedRunner(
      { ...h.config, coordinatorUrl: proxy.url },
      { now: () => h.clock.now().getTime() },
    );
    try {
      await runner.step();
      await runner.settle();
      await runner.step();
      expect(reports).toBeGreaterThan(0);
      expect(runner.events.some((e) => e.event === 'reported' || e.event === 'acknowledged')).toBe(
        false,
      );
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(0);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });
});

it('actual Node24 CLI starts from private config, discovers work, reports/acks, and shuts down on SIGTERM', async () => {
  const h = await runnerHarness();
  const configFile = join(h.root, 'private-config.json');
  await writeFile(configFile, JSON.stringify(h.config), { mode: 0o600 });
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/cli/shared-runner.ts', '--config', configFile],
    {
      cwd: process.cwd(),
      env: { PATH: '/Users/egv/.nvm/versions/node/v24.1.0/bin:/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const exited = once(child, 'exit');
  let output = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('CLI acknowledgement timeout: ' + output)), 8000);
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('"event":"acknowledged"')) resolve();
      });
      child.once('error', reject);
    });
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
      outcome: 'completed',
    });
    expect(output).not.toContain('fake-contributor');
    child.kill('SIGTERM');
    const [code] = await exited;
    expect(code).toBe(0);
  } finally {
    if (timer) clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    await h.close();
  }
}, 10000);

it('source/artifact verification hashes actual binary bytes without UTF-8 replacement', async () => {
  const h = await runnerHarness();
  const bytes = Buffer.from([0, 255, 254, 128, 10]);
  const manifest = JSON.parse(await readFile(join(h.root, 'snapshot/manifest.json'), 'utf8'));
  manifest.files[0].digest = createHash('sha256').update(bytes).digest('hex');
  const serialized = canonicalCrewPayload(manifest);
  await writeFile(join(h.workspaceRoot, 'src/change.ts'), bytes);
  await writeFile(join(h.root, 'snapshot/src/change.ts'), bytes);
  await writeFile(join(h.root, 'snapshot/manifest.json'), serialized);
  h.outcome.sourceDigest = hash(serialized);
  h.outcome.artifacts[0]!.digest = hash(serialized);
  await writeFile(h.resultFile, JSON.stringify(h.outcome));
  const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
  try {
    await runner.step();
    await runner.settle();
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
      outcome: 'completed',
    });
  } finally {
    await runner.stop();
    await h.close();
  }
});

it('overlapping supervisor turns cannot launch two providers for one retained invitation', async () => {
  const h = await runnerHarness();
  const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
  try {
    await Promise.all([runner.step(), runner.step()]);
    await runner.settle();
    expect(runner.events.filter((e) => e.event === 'claimed')).toHaveLength(1);
    expect(runner.events.filter((e) => e.event === 'provider_started')).toHaveLength(1);
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(1);
  } finally {
    await runner.stop();
    await h.close();
  }
});

it('review supervisor rejects changed shared source bytes before any provider execution or SHIP', async () => {
  const h = await runnerHarness();
  const worker = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
  let reviewer: SharedRunner | undefined;
  try {
    await worker.step();
    await worker.settle();
    await writeFile(join(h.root, 'snapshot/src/change.ts'), 'tampered after completion');
    await writeFile(h.credentialFile, 'fake-other');
    const config = {
      ...h.config,
      hostId: 'host-b',
      agentId: 'agent-b',
      workspaces: [{ ...h.config.workspaces[0]!, id: 'workspace-b' }],
      profiles: [{ ...h.config.profiles[0]!, role: 'reviewer' }],
    };
    await writeFile(
      h.resultFile,
      JSON.stringify({
        decision: 'SHIP',
        feedback: 'untrusted result',
        sourceDigest: h.outcome.sourceDigest,
        evidenceDigest: hash('review'),
      }),
    );
    reviewer = new SharedRunner(config, { now: () => h.clock.now().getTime() });
    await reviewer.step();
    await reviewer.settle();
    expect(h.store.listReviewsForTask(h.ids.a)).toHaveLength(0);
    expect(
      reviewer.events.some(
        (e) =>
          e.event === 'provider_started' || e.event === 'reported' || e.event === 'acknowledged',
      ),
    ).toBe(false);
    expect(reviewer.events.some((e) => e.event === 'provider_result_rejected')).toBe(true);
  } finally {
    await reviewer?.stop();
    await worker.stop();
    await h.close();
  }
});

it('configured artifact origins normalize a trailing slash before checking shared artifact authority', async () => {
  const h = await runnerHarness();
  const runner = new SharedRunner(
    { ...h.config, artifactOrigins: h.config.artifactOrigins.map((origin) => origin + '/') },
    { now: () => h.clock.now().getTime() },
  );
  try {
    await runner.step();
    await runner.settle();
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
      outcome: 'completed',
    });
  } finally {
    await runner.stop();
    await h.close();
  }
});

describe('026-A1 private configured capability bootstrap', () => {
  it('omission normalizes to empty, and all invalid vectors are rejected locally', async () => {
    const h = await runnerHarness();
    try {
      const omitted = Object.fromEntries(
        Object.entries(h.config).filter(([key]) => key !== 'capabilities'),
      );
      expect(validateRunnerConfiguration(omitted).capabilities).toEqual([]);
      for (const capabilities of [
        null,
        'typescript',
        [42],
        [''],
        ['typescript', 'typescript'],
        Array.from({ length: 33 }, (_, i) => 'cap-' + i),
        ['x'.repeat(129)],
      ])
        expect(() => validateRunnerConfiguration({ ...h.config, capabilities })).toThrow(
          /RunnerConfiguration/,
        );
      expect(
        validateRunnerConfiguration({ ...h.config, capabilities: ['x'.repeat(128)] }).capabilities,
      ).toEqual(['x'.repeat(128)]);
    } finally {
      await h.close();
    }
  });
  for (const mode of ['http', 'mcp'] as const)
    it(`${mode}: forbidden advertisement is denied without fallback or new session/work effects`, async () => {
      const h = await runnerHarness();
      const before = h.store.listSharedSessions(tenant, 'scope').length;
      const client = mode === 'mcp' ? await h.loopbackMcp('fake-contributor') : undefined;
      const runner = new SharedRunner(
        { ...h.config, capabilities: ['ungranted'] },
        { now: () => h.clock.now().getTime(), mcpClient: client },
      );
      try {
        await expect(runner.step()).rejects.toThrow(/FORBIDDEN/);
        expect(runner.config.capabilities).toEqual(['ungranted']);
        expect(h.store.listSharedSessions(tenant, 'scope')).toHaveLength(before);
        expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments).toHaveLength(0);
        expect(runner.events.some((e) => e.event === 'provider_started')).toBe(false);
      } finally {
        await runner.stop();
        await h.close();
      }
    });
  for (const omitted of [true, false])
    it(`${omitted ? 'omitted' : 'explicit empty'} vector only discovers capability-free task requirements`, async () => {
      const h = await runnerHarness();
      const config = omitted
        ? Object.fromEntries(Object.entries(h.config).filter(([key]) => key !== 'capabilities'))
        : { ...h.config, capabilities: [] };
      const runner = new SharedRunner(config, { now: () => h.clock.now().getTime() });
      try {
        await runner.step();
        await runner.settle();
        expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments).toHaveLength(0);
        const metadata = h.store.getSharedRun(tenant, h.runId)!;
        metadata.taskLabels[h.ids.a]!.capabilities = [];
        h.store.putSharedRun(metadata);
        await runner.step();
        await runner.settle();
        expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
          outcome: 'completed',
        });
        expect(runner.config.capabilities).toEqual([]);
      } finally {
        await runner.stop();
        await h.close();
      }
    });
  it('response-loss registration retries retain exact configured vector, boot and request envelope', async () => {
    const h = await runnerHarness();
    const registrations: Record<string, unknown>[] = [];
    const proxy = await coordinatorProxy(h, async (path, body, response) => {
      if (path !== '/v1/shared/hosts/register') return false;
      registrations.push(body);
      const upstream = await fetch(h.baseUrl + path, {
        method: 'POST',
        headers: { authorization: 'Bearer fake-contributor', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await upstream.text();
      if (registrations.length === 1) {
        response.destroy();
        return true;
      }
      response.writeHead(upstream.status, { 'content-type': 'application/json' });
      response.end(text);
      return true;
    });
    const privateConfig = join(h.root, 'retry-private-config.json');
    await writeFile(privateConfig, JSON.stringify({ ...h.config, coordinatorUrl: proxy.url }), {
      mode: 0o600,
    });
    const runner = new SharedRunner(JSON.parse(await readFile(privateConfig, 'utf8')), {
      now: () => h.clock.now().getTime(),
    });
    try {
      await runner.step();
      await runner.settle();
      await runner.step();
      expect(registrations).toHaveLength(2);
      expect(registrations[0]).toEqual(registrations[1]);
      expect(registrations[0]!.capabilities).toEqual(['typescript']);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes[0]).toMatchObject({
        outcome: 'completed',
      });
      expect(runner.events.filter((e) => e.event === 'provider_started')).toHaveLength(1);
    } finally {
      await runner.stop();
      await proxy.close();
      await h.close();
    }
  });
});

describe.each(['memory', 'sqlite'] as const)(
  'attempt1 %s cancellation/current launch authority',
  (kind) => {
    for (const mode of ['cli', 'mcp'] as const) {
      for (const action of ['stop', 'fence'] as const) {
        it(`${mode}: ${action} during actual reviewer artifact preflight prevents any later provider start`, async () => {
          const h = await runnerHarness(kind);
          const worker = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
          let reviewer: SharedRunner | undefined;
          let gate: ReturnType<typeof h.holdArtifact> | undefined;
          try {
            await worker.step();
            await worker.settle();
            expect(h.store.getTask(tenant, h.ids.a)!.state).toBe('completed');
            gate = h.holdArtifact();
            await writeFile(h.credentialFile, 'fake-other');
            if (mode === 'mcp') await mcpProfile(h);
            const config = {
              ...h.config,
              hostId: 'host-b',
              agentId: 'agent-b',
              workspaces: [{ ...h.config.workspaces[0]!, id: 'workspace-b' }],
              profiles: [{ ...h.config.profiles[0]!, role: 'reviewer' }],
            };
            await writeFile(
              h.resultFile,
              JSON.stringify({
                decision: 'SHIP',
                feedback: 'fake independent evidence',
                sourceDigest: h.outcome.sourceDigest,
                evidenceDigest: hash('review'),
              }),
            );
            reviewer = new SharedRunner(config, {
              now: () => h.clock.now().getTime(),
              ...(mode === 'mcp' ? { mcpClient: await h.loopbackMcp('fake-other') } : {}),
            });
            await reviewer.step();
            await gate!.entered;
            expect(reviewer.events.some((e) => e.event === 'provider_started')).toBe(false);
            const stopping =
              action === 'stop' ? reviewer.stop() : fenceRunnerAssignment(h, 'review');
            if (action === 'fence') await stopping;
            gate?.release();
            await stopping;
            await reviewer.settle();
            expect(reviewer.events.filter((e) => e.event === 'provider_started')).toHaveLength(0);
            expect((await h.reportData()).context).toMatchObject({ role: 'worker' });
            expect(h.store.listReviewsForTask(h.ids.a)).toHaveLength(0);
            expect(
              reviewer.events.some(
                (e) =>
                  e.event === 'reported' || e.event === 'acknowledged' || e.event === 'renewed',
              ),
            ).toBe(false);
          } finally {
            gate?.release();
            await reviewer?.stop();
            await worker.stop();
            await h.close();
          }
        });
        it(`${mode}: ${action} while the actual claim response is held cannot leave a post-cancel provider`, async () => {
          const h = await runnerHarness(kind);
          if (mode === 'mcp') await mcpProfile(h);
          const held = await gatedRunnerClaim(h, mode);
          const runner = new SharedRunner(
            { ...h.config, coordinatorUrl: held.coordinatorUrl },
            { now: () => h.clock.now().getTime(), ...held.options },
          );
          let step: Promise<void> | undefined;
          try {
            step = runner.step().catch(() => {});
            await held.gate.entered;
            expect(runner.events.some((e) => e.event === 'provider_started')).toBe(false);
            const stopping = action === 'stop' ? runner.stop() : fenceRunnerAssignment(h, 'work');
            if (action === 'fence') await stopping;
            held.gate?.release();
            await stopping;
            await step;
            await runner.settle();
            expect(runner.events.filter((e) => e.event === 'provider_started')).toHaveLength(0);
            await expect(readFile(h.report, 'utf8')).rejects.toThrow(/ENOENT/);
            expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(0);
            expect(
              runner.events.some(
                (e) =>
                  e.event === 'reported' || e.event === 'acknowledged' || e.event === 'renewed',
              ),
            ).toBe(false);
          } finally {
            held.gate?.release();
            await step;
            await runner.stop();
            await held.close();
            await h.close();
          }
        });
      }
      if (mode === 'mcp')
        it('live MCP child cancellation settles the exact owned process without reporting success', async () => {
          const h = await runnerHarness(kind);
          await mcpProfile(h);
          h.config.profiles[0]!.args.push('delay');
          const runner = new SharedRunner(h.config, { now: () => h.clock.now().getTime() });
          try {
            await runner.step();
            await vi.waitFor(async () => expect(await h.reportData()).toBeTruthy());
            const started = runner.events.find((e) => e.event === 'provider_started')!;
            await runner.stop();
            expect(runner.events).toContainEqual(
              expect.objectContaining({
                event: 'provider_exit',
                processInstanceId: started.processInstanceId,
              }),
            );
            expect(runner.events).toContainEqual(
              expect.objectContaining({
                event: 'cancelled',
                confirmed: true,
                processInstanceId: started.processInstanceId,
              }),
            );
            expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(0);
          } finally {
            await runner.stop();
            await h.close();
          }
        });
    }
  },
);
