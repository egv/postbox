import { Value } from '@sinclair/typebox/value';
import { sharedDefinition } from '../../src/contracts/shared';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeWaker } from '../helpers';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, writeFile, readFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalCrewPayload } from '../../src/store/store';
import { describe, expect, it, vi } from 'vitest';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import {
  envelope,
  hash,
  tenant,
  tokens,
  grantInput,
  registerInput,
  workspace,
} from '../helpers/shared-026';

it('A3 maximum bounded identifiers and Blocker fit while cross-kind and missing contexts are forbidden', () => {
  const id = 'i'.repeat(128);
  const notice = {
    messageId: id,
    correlationId: id,
    scopeId: id,
    runId: id,
    summary: '\u0000'.repeat(2048),
    createdAt: '2026-01-01T00:00:00.000Z',
    kind: 'change_request',
    planningAttempt: 0,
    changeRequestId: id,
    blocker: {
      classification: 'in_scope_prerequisite',
      reason: '\u0000'.repeat(2048),
      affectedTaskIds: Array.from({ length: 100 }, (_, i) => String(i).padStart(128, '0')),
      evidenceDigest: hash('maximum'),
    },
  };
  const schema = sharedDefinition('ControlBusEnvelope');
  expect(Value.Check(schema, notice)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify({ deliveries: [notice] }), 'utf8')).toBeLessThan(
    512 * 1024,
  );
  expect(Value.Check(schema, { ...notice, blocker: undefined })).toBe(false);
  expect(Value.Check(schema, { ...notice, changeRequestId: undefined })).toBe(false);
  expect(
    Value.Check(schema, {
      ...notice,
      blocker: { ...notice.blocker, privateRoot: '/private/not-shared' },
    }),
  ).toBe(false);
  for (const kind of ['planning_request', 'coordinator_fenced']) {
    expect(Value.Check(schema, { ...notice, kind })).toBe(false);
    const other: Record<string, unknown> = { ...notice };
    delete other.blocker;
    expect(Value.Check(schema, { ...other, kind })).toBe(true);
  }
});

async function wire(
  h: GitHubHarness,
  transport: 'http' | 'mcp',
  operation: string,
  input: Record<string, unknown>,
  token = tokens.operator,
) {
  if (transport === 'mcp') {
    const client = await h.loopbackMcp(token);
    const response = await client.callTool({
      name: 'postbox_shared_' + operation,
      arguments: input,
    });
    return {
      ok: !response.isError,
      body: JSON.parse((response.content as Array<{ text: string }>)[0]!.text) as Record<
        string,
        unknown
      >,
    };
  }
  const address = h.app.server.address();
  if (!address || typeof address === 'string') throw Error('private listener');
  const tool = catalog.tools.find((t) => t.name === 'postbox_shared_' + operation)!;
  const response = await fetch('http://127.0.0.1:' + address.port + tool.http.path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  return { ok: response.ok, body: (await response.json()) as Record<string, unknown> };
}
async function graphHarness(kind: 'memory' | 'sqlite', transport: 'http' | 'mcp', width = 3) {
  const h = await githubHarness(kind);
  const files = new Map<string, string>();
  const server = createServer(async (request, response) => {
    const file = files.get(request.url ?? '');
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    response.end(await readFile(file));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('owned artifact listener');
  const origin = 'http://127.0.0.1:' + address.port;
  Object.assign(h.shared, { artifactOrigins: [origin] });
  const call = (operation: string, input: Record<string, unknown>, token = tokens.operator) =>
    wire(h, transport, operation, input, token);
  try {
    await h.bootstrap();
    const admitted = await h.admit();
    const runId = String(admitted.body.runId);
    const planning = await h.planning();
    const task = (key: string, dependsOn: string[] = []) => ({
      key,
      title: key,
      description: 'Bounded ' + key,
      dependsOn,
      substantial: true,
      integration: key === 'integration',
      role: 'worker' as const,
      capabilities: ['typescript'],
      reviewCapabilities: ['typescript'],
    });
    const extra = Array.from({ length: width - 3 }, (_, i) => task('extra-' + i));
    expect(
      (
        await call(
          'plan',
          {
            ...planning.input,
            tasks: [
              task('sibling'),
              task('original', ['sibling', ...extra.map((t) => t.key)]),
              task('integration', ['sibling', 'original']),
              ...extra,
            ],
          },
          tokens.contributor,
        )
      ).ok,
    ).toBe(true);
    const reviewWorkspace = { ...workspace, id: 'workspace-review-a' };
    h.shared.credentials[1]!.workspaces.push(reviewWorkspace);
    expect(
      (
        await call(
          'grant_put',
          {
            ...grantInput('expanded-a-grant'),
            expectedRevision: 1,
            workspaces: [workspace, reviewWorkspace],
          },
          tokens.contributor,
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await call(
          'grant_put',
          {
            ...grantInput('grant-b'),
            poolId: 'pool-b',
            roles: ['worker', 'reviewer'],
            workspaces: [{ ...workspace, id: 'workspace-b' }],
          },
          tokens.other,
        )
      ).ok,
    ).toBe(true);
    const reviewer = (
      await call(
        'host_register',
        {
          ...registerInput('reviewer-a'),
          agentId: 'reviewer-a',
          hostId: 'host-review-a',
          roles: ['reviewer'],
          workspaceIds: ['workspace-review-a'],
        },
        tokens.contributor,
      )
    ).body;
    const worker = (
      await call(
        'host_register',
        {
          ...registerInput('worker-b'),
          agentId: 'worker-b',
          hostId: 'host-b',
          roles: ['worker'],
          workspaceIds: ['workspace-b'],
        },
        tokens.other,
      )
    ).body;
    const id = (key: string) =>
      h.store
        .listTasks(runId)
        .find((t) => h.store.getSharedRun(tenant, runId)!.taskLabels[t.id]!.key === key)!.id;
    const inbox = async (role: 'worker' | 'reviewer') => {
      const session = role === 'worker' ? worker : reviewer;
      const deliveries = (
        await call(
          'inbox',
          {
            contractVersion: '1.0',
            correlationId: 'discover-' + role,
            scopeId: 'scope',
            sessionId: session.sessionId,
            generation: session.generation,
            role,
            waitMs: 0,
            limit: 100,
          },
          role === 'worker' ? tokens.other : tokens.contributor,
        )
      ).body.deliveries as Array<Record<string, unknown>>;
      return deliveries.filter(
        (i) => i.kind === (role === 'worker' ? 'work_available' : 'review_available'),
      );
    };
    const claim = async (key: string, role: 'worker' | 'reviewer' = 'worker') => {
      const invite = (await inbox(role)).find((i) => i.taskId === id(key));
      expect(invite, key + ' actual invitation').toBeDefined();
      const session = role === 'worker' ? worker : reviewer;
      const result = await call(
        'claim',
        {
          ...envelope('claim-' + key + '-' + role + '-' + invite!.attempt),
          runId,
          sessionId: session.sessionId,
          generation: session.generation,
          kind: role === 'worker' ? 'work' : 'review',
          processInstanceId: key + '-' + role,
          taskId: invite!.taskId,
          expectedAttempt: invite!.attempt,
          invitationMessageId: invite!.messageId,
          ...(role === 'reviewer' ? { expectedSourceDigest: invite!.sourceDigest } : {}),
        },
        role === 'worker' ? tokens.other : tokens.contributor,
      );
      expect(result.ok, JSON.stringify(result.body)).toBe(true);
      return result.body;
    };
    const identity = (a: Record<string, unknown>) => ({
      runId,
      sessionId: a.sessionId,
      generation: a.generation,
      taskId: a.taskId,
      assignmentId: a.assignmentId,
      attempt: a.attempt,
      token: a.token,
      processInstanceId: a.processInstanceId,
    });
    const acknowledge = async (role: 'worker' | 'reviewer', taskId: unknown) => {
      const session = role === 'worker' ? worker : reviewer;
      const ids = (await inbox(role)).filter((i) => i.taskId === taskId).map((i) => i.messageId);
      if (ids.length)
        expect(
          (
            await call(
              'inbox_ack',
              {
                ...envelope('ack-' + role + '-' + taskId),
                scopeId: 'scope',
                sessionId: session.sessionId,
                generation: session.generation,
                role,
                messageIds: ids,
              },
              role === 'worker' ? tokens.other : tokens.contributor,
            )
          ).ok,
        ).toBe(true);
    };
    const complete = async (key: string, review = true) => {
      const a = await claim(key),
        directory = join(h.root, 'graph-evidence', key + '-' + a.attempt);
      await mkdir(join(directory, 'src'), { recursive: true });
      const content = 'export const unit = ' + JSON.stringify(key) + ';\n';
      const manifest = canonicalCrewPayload({
        repositoryId: '20',
        baseRevision: 'a'.repeat(40),
        files: [{ path: 'src/change.ts', digest: hash(content), mode: 'file' }],
      });
      const evidence = canonicalCrewPayload({
        command: 'fake-source-check',
        exit: 0,
        checks: [{ name: 'test', status: 'pass' }],
        sourceDigest: hash(manifest),
      });
      for (const [name, bytes] of [
        ['src/change.ts', content],
        ['manifest.json', manifest],
        ['evidence.json', evidence],
      ]) {
        await writeFile(join(directory, name!), bytes!);
        files.set('/' + key + '/' + name, join(directory, name!));
      }
      const artifacts = [
        {
          kind: 'source',
          uri: origin + '/' + key + '/manifest.json',
          digest: hash(manifest),
          shareWithTaskIds: [String(a.taskId)],
        },
        {
          kind: 'evidence',
          uri: origin + '/' + key + '/evidence.json',
          digest: hash(evidence),
          shareWithTaskIds: [String(a.taskId)],
        },
      ];
      const result = await call(
        'outcome',
        {
          ...envelope('outcome-' + key),
          ...identity(a),
          outcome: 'completed',
          sourceDigest: hash(manifest),
          evidenceDigest: hash(evidence),
          checks: [{ name: 'test', status: 'pass', evidenceDigest: hash(evidence) }],
          artifacts,
        },
        tokens.other,
      );
      expect(result.ok).toBe(true);
      await acknowledge('worker', a.taskId);
      if (review) await ship(key);
      return a;
    };
    const ship = async (key: string) => {
      const a = await claim(key, 'reviewer');
      const artifacts = a.artifacts as Array<{ uri: string; digest: string; kind: string }>;
      for (const artifact of artifacts) {
        const response = await fetch(artifact.uri);
        const bytes = await response.text();
        expect(response.ok).toBe(true);
        expect(hash(bytes)).toBe(artifact.digest);
        if (artifact.kind === 'source') {
          expect(artifact.digest).toBe(a.sourceDigest);
          for (const file of (
            JSON.parse(bytes) as { files: Array<{ path: string; digest: string }> }
          ).files)
            expect(hash(await (await fetch(new URL(file.path, artifact.uri))).text())).toBe(
              file.digest,
            );
        }
      }
      const result = await call(
        'review',
        {
          ...envelope('independent-review-' + key),
          ...identity(a),
          sourceDigest: a.sourceDigest,
          decision: 'SHIP',
          feedback: 'Independent user read and hashed actual granted source/check bytes',
          evidenceDigest: hash(canonicalCrewPayload(artifacts)),
        },
        tokens.contributor,
      );
      expect(result.ok, JSON.stringify(result.body)).toBe(true);
      await acknowledge('reviewer', a.taskId);
    };
    const reconcile = async () => {
      const result = await call('reconcile', {
        ...envelope('reconcile-' + h.store.getCrewRevision(tenant, runId)),
        runId,
      });
      expect(result.ok).toBe(true);
      expect(result.body.uncertain).toBe(0);
    };
    await reconcile();
    return {
      h,
      runId,
      planning,
      worker,
      reviewer,
      task,
      call,
      id,
      inbox,
      claim,
      identity,
      complete,
      ship,
      reconcile,
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await h.close();
      },
    };
  } catch (error) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await h.close();
    throw error;
  }
}

async function productionInbox(
  g: Awaited<ReturnType<typeof graphHarness>>,
  mode: 'http' | 'mcp',
  token: string = tokens.contributor,
) {
  if (mode === 'http')
    return {
      call: (operation: string, input: Record<string, unknown>) => g.call(operation, input, token),
      close: async () => {},
    };
  const address = g.h.app.server.address();
  if (!address || typeof address === 'string') throw Error('private listener');
  const credentialFile = join(g.h.root, 'inbox-bridge-' + hash(token).slice(0, 12) + '.token');
  const configFile = join(g.h.root, 'inbox-bridge-' + hash(token).slice(0, 12) + '.json');
  await writeFile(credentialFile, token, { mode: 0o600 });
  await writeFile(
    configFile,
    JSON.stringify({
      coordinatorUrl: 'http://127.0.0.1:' + address.port,
      credentialFile,
      scopeId: 'scope',
      hostId: 'inbox-bridge',
      agentId: 'inbox-bridge',
      maxConcurrent: 1,
      acceptedDesignReceiptId: 'design',
      workspaces: [{ ...workspace, root: g.h.root }],
      profiles: [
        {
          role: 'planner',
          provider: 'unused-fake',
          transport: 'cli',
          executable: process.execPath,
          args: [],
          allowedEnvKeys: [],
        },
      ],
      artifactOrigins: [],
    }),
    { mode: 0o600 },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/cli/shared-mcp.ts', '--config', configFile],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? '', TSX_DISABLE_CACHE: '1' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'S7-A3-real-production-inbox', version: '1.0' });
  try {
    await client.connect(transport);
  } catch (e) {
    await transport.close();
    throw e;
  }
  const pid = transport.pid;
  return {
    call: async (operation: string, input: Record<string, unknown>) => {
      const result = await client.callTool({
        name: 'postbox_shared_' + operation,
        arguments: input,
      });
      return {
        ok: !result.isError,
        body: JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<
          string,
          unknown
        >,
      };
    },
    close: async () => {
      await client.close();
      if (process.env.POSTBOX_S7_INBOX_EVIDENCE)
        await appendFile(
          process.env.POSTBOX_S7_INBOX_EVIDENCE,
          JSON.stringify({
            event: 'bridge-closed',
            pid,
            root: g.h.root,
            command: process.execPath,
            args: ['--import', 'tsx', 'src/cli/shared-mcp.ts', '--config', configFile],
          }) + '\n',
        );
    },
  };
}

describe.each(['memory', 'sqlite'] as const)('%s S7 graph changes', (kind) => {
  it.each(['http', 'mcp'] as const)(
    '%s S8 production P2 request/decision/amend pairs preserve distinct authority and exact replay',
    async (mode) => {
      const g = await graphHarness(kind, 'http');
      let operator: Awaited<ReturnType<typeof productionInbox>> | undefined;
      let planner: Awaited<ReturnType<typeof productionInbox>> | undefined;
      try {
        operator = await productionInbox(g, mode, tokens.operator);
        planner = await productionInbox(g, mode, tokens.contributor);
        const requestInput = {
          ...envelope('S8-P2-request'),
          runId: g.runId,
          blocker: {
            classification: 'owner_decision',
            reason: 'Explicit bounded prerequisite decision',
            affectedTaskIds: [g.id('original')],
            evidenceDigest: hash('S8-public-P2-evidence'),
          },
        };
        const request = await operator.call('change_request', requestInput);
        expect(request.ok).toBe(true);
        expect(Value.Check(sharedDefinition('ChangeView'), request.body)).toBe(true);
        expect((await operator.call('change_request', requestInput)).body).toEqual(request.body);
        const decisionInput = {
          ...envelope('S8-P2-decision'),
          runId: g.runId,
          changeRequestId: request.body.requestId,
          expectedRevision: request.body.revision,
          decision: 'approved',
          reason: 'Approve only the named prerequisite scope',
        };
        const before = g.h.store.getCrewRevision(tenant, g.runId);
        const denied = await planner.call('change_decide', decisionInput);
        expect(denied.ok).toBe(false);
        expect(denied.body.code).toBe('FORBIDDEN');
        expect(Value.Check(sharedDefinition('Error'), denied.body)).toBe(true);
        expect(denied.body.correlationId).toBe(decisionInput.correlationId);
        expect(g.h.store.getCrewRevision(tenant, g.runId)).toBe(before);
        const decided = await operator.call('change_decide', decisionInput);
        expect(decided.ok).toBe(true);
        expect(decided.body.state).toBe('approved');
        expect((await operator.call('change_decide', decisionInput)).body).toEqual(decided.body);
        const authority: Record<string, unknown> = { ...g.planning.input };
        delete authority.tasks;
        const amendInput = {
          ...authority,
          ...envelope('S8-P2-amend'),
          changeRequestId: request.body.requestId,
          expectedRevision: decided.body.revision,
          newTasks: [g.task('S8-design'), g.task('S8-implementation', ['S8-design'])],
          addDependencies: [{ taskId: g.id('original'), dependsOn: ['S8-implementation'] }],
        };
        const wrongPlanner = await operator.call('change_amend', amendInput);
        expect(wrongPlanner.ok).toBe(false);
        expect(wrongPlanner.body.code).toBe('FORBIDDEN');
        expect(g.h.store.listTasks(g.runId)).toHaveLength(3);
        const amended = await planner.call('change_amend', amendInput);
        expect(amended.ok, JSON.stringify(amended.body)).toBe(true);
        expect(Value.Check(sharedDefinition('RunView'), amended.body)).toBe(true);
        expect((await planner.call('change_amend', amendInput)).body).toEqual(amended.body);
        const records = g.h.store.listCrewRecords(tenant, g.runId);
        for (const kind of ['request', 'decision', 'amendment'])
          expect(records.filter((r) => r.kind === kind)).toHaveLength(1);
        expect(g.h.store.listTasks(g.runId)).toHaveLength(5);
        if (process.env.POSTBOX_S8_PARITY_EVIDENCE)
          await appendFile(
            process.env.POSTBOX_S8_PARITY_EVIDENCE,
            JSON.stringify({
              kind,
              mode,
              runId: g.runId,
              requestId: request.body.requestId,
              operations: ['change_request', 'change_decide', 'change_amend'],
              success: true,
              exactReplay: true,
              wrongRoleCode: denied.body.code,
              wrongControlCode: wrongPlanner.body.code,
              records: records.map((r) => ({ kind: r.kind, key: r.key })),
              root: g.h.root,
            }) + '\n',
          );
      } finally {
        await planner?.close();
        await operator?.close();
        await g.close();
      }
    },
    30000,
  );
  describe.each(['http', 'mcp'] as const)('%s A3 exact control boundary', (mode) => {
    it.each(['oversize', 'record-binding', 'design-revoked-during-read'] as const)(
      'preserves exact pending context and authority under %s',
      async (boundary) => {
        const g = await graphHarness(kind, 'http');
        let wire: Awaited<ReturnType<typeof productionInbox>> | undefined;
        try {
          wire = await productionInbox(g, mode);
          const session = g.planning.session;
          const input = {
            contractVersion: '1.0',
            correlationId: 'boundary-inbox',
            scopeId: 'scope',
            sessionId: session.sessionId,
            generation: session.generation,
            role: 'planner',
            limit: 100,
            waitMs: 0,
          };
          expect(
            (
              await wire.call('inbox_ack', {
                ...envelope('boundary-initial-ack'),
                scopeId: 'scope',
                sessionId: session.sessionId,
                generation: session.generation,
                role: 'planner',
                messageIds: [g.planning.invitation.messageId],
              })
            ).ok,
          ).toBe(true);
          const blockers = ['original', 'sibling'].map((key) => ({
            classification: 'in_scope_prerequisite',
            reason: 'Same human wording',
            affectedTaskIds: [g.id(key)],
            evidenceDigest: hash('request-' + key),
          }));
          const oldNow = g.h.clock.now.bind(g.h.clock);
          const time = vi.spyOn(g.h.clock, 'now');
          if (boundary === 'oversize')
            time.mockImplementation(() => {
              const date = oldNow();
              date.toISOString = () => '2026-01-01T00:00:00.' + '0'.repeat(600000) + 'Z';
              return date;
            });
          let first: Awaited<ReturnType<typeof g.call>>;
          try {
            first = await g.call('change_request', {
              ...envelope('boundary-first'),
              runId: g.runId,
              blocker: blockers[0],
            });
          } finally {
            time.mockRestore();
          }
          expect(first!.ok).toBe(true);
          const firstId = String(first!.body.requestId);
          const firstRecord = g.h.store
            .listCrewRecords(tenant, g.runId)
            .find((r) => r.key === firstId)!;
          const messageId = String(firstRecord.payload.messageId);
          const actor = g.h.store.getSharedRun(tenant, g.runId)!.coordination!.coordinatorActorId;
          if (boundary === 'record-binding') {
            const second = await g.call('change_request', {
              ...envelope('boundary-second'),
              runId: g.runId,
              blocker: blockers[1],
            });
            expect(second.ok).toBe(true);
            const original = g.h.store.getMessage.bind(g.h.store);
            vi.spyOn(g.h.store, 'getMessage').mockImplementation((tenantId, id) => {
              const message = original(tenantId, id);
              return message && id === messageId
                ? {
                    ...message,
                    body: {
                      ...(message.body as Record<string, unknown>),
                      changeRequestId: second.body.requestId,
                      blocker: { reason: 'PRIVATE-UNTRUSTED-BODY', privateRoot: '/not-shared' },
                    },
                  }
                : message;
            });
          }
          if (boundary === 'design-revoked-during-read') {
            const original = g.h.services.bus.fetchSelected.bind(g.h.services.bus);
            vi.spyOn(g.h.services.bus, 'fetchSelected').mockImplementation((caller, ids) => {
              const result = original(caller, ids);
              g.h.acceptedDesigns[0]!.enabled = false;
              return result;
            });
          }
          const before = {
            delivery: structuredClone(
              g.h.store.getDeliveryForMessageAndRecipient(tenant, messageId, actor),
            ),
            revision: g.h.store.getCrewRevision(tenant, g.runId),
            records: g.h.store.listCrewRecords(tenant, g.runId),
          };
          const response = await wire.call('inbox', input);
          if (boundary === 'record-binding') {
            expect(response.ok).toBe(true);
            const notice = (response.body.deliveries as Array<Record<string, unknown>>).find(
              (n) => n.messageId === messageId,
            )!;
            expect.soft(notice.changeRequestId).toBe(firstId);
            expect.soft(notice.blocker).toEqual(blockers[0]);
            expect(JSON.stringify(response.body)).not.toContain('PRIVATE-UNTRUSTED-BODY');
          } else {
            expect.soft(response.ok).toBe(false);
            expect
              .soft(response.body.code)
              .toBe(boundary === 'oversize' ? 'INTERNAL' : 'DESIGN_NOT_ACCEPTED');
            expect.soft(Value.Check(sharedDefinition('Error'), response.body)).toBe(true);
            expect(JSON.stringify(response.body)).not.toContain('600000');
          }
          expect(g.h.store.getDeliveryForMessageAndRecipient(tenant, messageId, actor)).toEqual(
            before.delivery,
          );
          expect(g.h.store.getCrewRevision(tenant, g.runId)).toBe(before.revision);
          expect(g.h.store.listCrewRecords(tenant, g.runId)).toEqual(before.records);
        } finally {
          vi.restoreAllMocks();
          await wire?.close();
          await g.close();
        }
      },
      30000,
    );
  });
  it.each(['http', 'mcp'] as const)(
    '%s bounded whole-notice InboxView batches drain maximum Blockers without loss',
    async (mode) => {
      const g = await graphHarness(kind, 'http', 20);
      let wire: Awaited<ReturnType<typeof productionInbox>> | undefined;
      try {
        // Keep maximum-size Blocker coverage with a graph built through bounded
        // plans and amendments rather than an invalid 100-task initial plan.
        const authority: Record<string, unknown> = { ...g.planning.input };
        delete authority.tasks;
        for (let batch = 0; batch < 4; batch++) {
          const request = await g.call('change_request', {
            ...envelope('expand-graph-request-' + batch),
            runId: g.runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Add bounded prerequisites for maximum-size Blocker coverage',
              affectedTaskIds: [g.id('original')],
              evidenceDigest: hash('expand-graph-' + batch),
            },
          });
          expect(request.ok, JSON.stringify(request.body)).toBe(true);
          const newTasks = Array.from({ length: 20 }, (_, index) =>
            g.task('bounded-extra-' + batch + '-' + index),
          );
          const amended = await g.call(
            'change_amend',
            {
              ...authority,
              ...envelope('expand-graph-amend-' + batch),
              changeRequestId: request.body.requestId,
              expectedRevision: g.h.store.getCrewRevision(tenant, g.runId),
              newTasks,
              addDependencies: [
                { taskId: g.id('original'), dependsOn: newTasks.map((task) => task.key) },
              ],
            },
            tokens.contributor,
          );
          expect(amended.ok, JSON.stringify(amended.body)).toBe(true);
        }
        wire = await productionInbox(g, mode);
        const session = g.planning.session;
        const input = {
          contractVersion: '1.0',
          correlationId: 'bounded-inbox',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          role: 'planner',
          limit: 100,
          waitMs: 0,
        };
        expect(
          (
            await wire.call('inbox_ack', {
              ...envelope('ack-initial-control'),
              scopeId: 'scope',
              sessionId: session.sessionId,
              generation: session.generation,
              role: 'planner',
              messageIds: [g.planning.invitation.messageId],
            })
          ).ok,
        ).toBe(true);
        const affectedTaskIds = g.h.store.listTasks(g.runId).map((t) => t.id);
        expect(affectedTaskIds).toHaveLength(100);
        const blocker = {
          classification: 'in_scope_prerequisite',
          reason: '\u0000'.repeat(2048),
          affectedTaskIds,
          evidenceDigest: hash('maximum actual Blocker'),
        };
        const requests: string[] = [];
        for (let i = 0; i < 24; i++) {
          const r = await g.call('change_request', {
            ...envelope('large-request-' + i),
            runId: g.runId,
            blocker,
          });
          expect(r.ok).toBe(true);
          requests.push(String(r.body.requestId));
        }
        const first = await wire.call('inbox', input);
        expect(first.ok).toBe(true);
        const firstNotices = first.body.deliveries as Array<Record<string, unknown>>;
        expect
          .soft(Buffer.byteLength(JSON.stringify(first.body), 'utf8'))
          .toBeLessThanOrEqual(512 * 1024);
        expect.soft(firstNotices.length).toBeLessThan(requests.length);
        expect(firstNotices.length).toBeGreaterThan(0);
        expect((await wire.call('inbox', input)).body).toEqual(first.body);
        expect((await wire.call('inbox', { ...input, limit: 1 })).body.deliveries).toHaveLength(1);
        const seen = new Set<string>(),
          batches: Array<{ bytes: number; count: number }> = [];
        let batch = first;
        for (let pass = 0; pass < 10; pass++) {
          const notices = batch.body.deliveries as Array<Record<string, unknown>>;
          if (!notices.length) break;
          batches.push({
            bytes: Buffer.byteLength(JSON.stringify(batch.body), 'utf8'),
            count: notices.length,
          });
          expect.soft(batches.at(-1)!.bytes).toBeLessThanOrEqual(512 * 1024);
          for (const notice of notices) {
            expect(Value.Check(sharedDefinition('ControlBusEnvelope'), notice)).toBe(true);
            expect(notice.blocker).toEqual(blocker);
            expect(requests).toContain(notice.changeRequestId);
            expect(seen.has(String(notice.changeRequestId))).toBe(false);
            const status = await g.call('status', {
              contractVersion: '1.0',
              correlationId: 'current-decision',
              runId: g.runId,
            });
            const decided = await g.call('change_decide', {
              ...envelope('decline-' + notice.changeRequestId),
              runId: g.runId,
              changeRequestId: notice.changeRequestId,
              expectedRevision: status.body.revision,
              decision: 'declined',
              reason: 'Explicit bounded test settlement',
            });
            expect(decided.ok).toBe(true);
            seen.add(String(notice.changeRequestId));
          }
          expect(
            (
              await wire.call('inbox_ack', {
                ...envelope('ack-batch-' + pass),
                scopeId: 'scope',
                sessionId: session.sessionId,
                generation: session.generation,
                role: 'planner',
                messageIds: notices.map((n) => n.messageId),
              })
            ).ok,
          ).toBe(true);
          batch = await wire.call('inbox', input);
          expect(batch.ok).toBe(true);
        }
        expect([...seen].sort()).toEqual(requests.sort());
        expect(batch.body.deliveries).toEqual([]);
        if (process.env.POSTBOX_S7_INBOX_EVIDENCE)
          await appendFile(
            process.env.POSTBOX_S7_INBOX_EVIDENCE,
            JSON.stringify({
              event: 'batch-drained',
              kind,
              mode,
              batches,
              requests,
              seen: [...seen],
              affectedTaskIds,
              maxReasonLength: blocker.reason.length,
              root: g.h.root,
            }) + '\n',
          );
      } finally {
        await wire?.close();
        await g.close();
      }
    },
    60000,
  );
  it.each(['http', 'mcp'] as const)(
    '%s owner decision blocks only affected work and uses actual operator authority',
    async (transport) => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        const admission = await h.admit();
        expect(admission.status).toBe(200);
        const planning = await h.planning();
        expect((await h.request('plan', planning.input, tokens.contributor)).status).toBe(200);
        const task = h.store
          .listTasks(String(admission.body.runId))
          .find((t) => h.store.getSharedRun(tenant, t.crewRunId)!.taskLabels[t.id]!.key === 'a')!;
        const input = {
          ...envelope('owner-request'),
          runId: task.crewRunId,
          blocker: {
            classification: 'owner_decision',
            reason: 'Choose bounded prerequisite behavior',
            affectedTaskIds: [task.id],
            evidenceDigest: hash('actual bounded blocker evidence'),
          },
        };
        let body: Record<string, unknown>;
        if (transport === 'http') {
          const address = h.app.server.address();
          if (!address || typeof address === 'string') throw Error('private listener');
          const tool = catalog.tools.find((t) => t.name === 'postbox_shared_change_request')!;
          const response = await fetch('http://127.0.0.1:' + address.port + tool.http.path, {
            method: 'POST',
            headers: {
              authorization: 'Bearer ' + tokens.operator,
              'content-type': 'application/json',
            },
            body: JSON.stringify(input),
          });
          body = (await response.json()) as Record<string, unknown>;
          expect(response.status, JSON.stringify(body)).toBe(200);
        } else {
          const client = await h.loopbackMcp(tokens.operator);
          const response = await client.callTool({
            name: 'postbox_shared_change_request',
            arguments: input,
          });
          expect(response.isError, JSON.stringify(response)).not.toBe(true);
          body = JSON.parse((response.content as Array<{ text: string }>)[0]!.text) as Record<
            string,
            unknown
          >;
        }
        expect(body).toMatchObject({ state: 'pending', affectedTaskIds: [task.id] });
        expect(h.store.getTask(tenant, task.id)!.state).toBe('needs_human');
        expect(
          h.store.listCrewRecords(tenant, task.crewRunId).filter((r) => r.kind === 'request'),
        ).toHaveLength(1);
        const denied = await wire(
          h,
          transport,
          'change_decide',
          {
            ...envelope('worker-cannot-decide'),
            runId: task.crewRunId,
            changeRequestId: body.requestId,
            expectedRevision: h.store.getCrewRevision(tenant, task.crewRunId),
            decision: 'approved',
            reason: 'Bounded operator decision',
          },
          tokens.contributor,
        );
        expect(denied.body.code).toBe('FORBIDDEN');
        const decided = await wire(h, transport, 'change_decide', {
          ...envelope('operator-decides'),
          runId: task.crewRunId,
          changeRequestId: body.requestId,
          expectedRevision: h.store.getCrewRevision(tenant, task.crewRunId),
          decision: 'approved',
          reason: 'Owner authorizes only requested bounded tasks',
        });
        expect(decided.ok, JSON.stringify(decided.body)).toBe(true);
        expect(decided.body.state).toBe('approved');
      } finally {
        await h.close();
      }
    },
  );
  it.each(['http', 'mcp'] as const)(
    '%s trusted current planner adds a real prerequisite over the existing graph',
    async (transport) => {
      const h = await githubHarness(kind);
      try {
        await h.bootstrap();
        const admission = await h.admit();
        const planning = await h.planning();
        expect((await h.request('plan', planning.input, tokens.contributor)).status).toBe(200);
        const runId = String(admission.body.runId),
          task = h.store
            .listTasks(runId)
            .find((t) => h.store.getSharedRun(tenant, runId)!.taskLabels[t.id]!.key === 'a')!;
        const requested = await wire(h, transport, 'change_request', {
          ...envelope('technical-request'),
          runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Design prerequisite within approved scope',
            affectedTaskIds: [task.id],
            evidenceDigest: hash('prerequisite evidence'),
          },
        });
        expect(requested.ok).toBe(true);
        const { tasks: _tasks, ...control } = planning.input;
        void _tasks;
        const amended = await wire(
          h,
          transport,
          'change_amend',
          {
            ...control,
            ...envelope('trusted-amend'),
            expectedRevision: h.store.getCrewRevision(tenant, runId),
            changeRequestId: requested.body.requestId,
            newTasks: [
              {
                key: 'design-prerequisite',
                title: 'Independent design prerequisite',
                description: 'Review exact bounded design',
                dependsOn: [],
                substantial: true,
                integration: false,
                role: 'worker',
                capabilities: ['typescript'],
                reviewCapabilities: ['typescript'],
              },
            ],
            addDependencies: [{ taskId: task.id, dependsOn: ['design-prerequisite'] }],
          },
          tokens.contributor,
        );
        expect(amended.ok, JSON.stringify(amended.body)).toBe(true);
        expect(h.store.listTasks(runId)).toHaveLength(4);
        const added = h.store
          .listTasks(runId)
          .find(
            (t) =>
              h.store.getSharedRun(tenant, runId)!.taskLabels[t.id]!.key === 'design-prerequisite',
          )!;
        expect(h.store.getTask(tenant, task.id)!.dependsOn).toContain(added.id);
        expect(added.state).toBe('ready');
      } finally {
        await h.close();
      }
    },
  );
  it.each(['http', 'mcp'] as const)(
    '%s two sequential current-source independently reviewed prerequisites preserve accepted sibling and used attempt',
    async (transport) => {
      const g = await graphHarness(kind, transport);
      try {
        const { h, runId } = g;
        await g.complete('sibling');
        const sibling = h.store.getTask(tenant, g.id('sibling'))!,
          oldReviews = h.store.listReviewsForTask(sibling.id);
        const work = await g.claim('original');
        const blocker = {
          classification: 'in_scope_prerequisite',
          reason: 'Need independently accepted design then implementation prerequisites',
          affectedTaskIds: [String(work.taskId)],
          evidenceDigest: hash('actual released worker blocker'),
        };
        expect(
          (
            await g.call(
              'outcome',
              {
                ...envelope('release-original'),
                ...g.identity(work),
                outcome: 'failed',
                note: 'Released actual assignment for bounded prerequisite',
                evidenceDigest: blocker.evidenceDigest,
                blocker,
              },
              tokens.other,
            )
          ).ok,
        ).toBe(true);
        const request = await g.call(
          'change_request',
          { ...envelope('worker-prerequisite'), runId, blocker },
          tokens.other,
        );
        expect(request.ok, JSON.stringify(request.body)).toBe(true);
        const { tasks: _tasks, ...control } = g.planning.input;
        void _tasks;
        const input = {
          ...control,
          ...envelope('two-stage-additive'),
          runId,
          changeRequestId: request.body.requestId,
          expectedRevision: h.store.getCrewRevision(tenant, runId),
          newTasks: [g.task('design'), g.task('implementation', ['design'])],
          addDependencies: [{ taskId: work.taskId, dependsOn: ['implementation'] }],
        };
        const result = await g.call('change_amend', input, tokens.contributor);
        expect(result.ok, JSON.stringify(result.body)).toBe(true);
        expect(h.store.getTask(tenant, String(work.taskId))!.attempt).toBe(1);
        await g.reconcile();
        expect((await g.inbox('worker')).map((i) => i.taskId)).toEqual([g.id('design')]);
        await g.complete('design', false);
        expect((await g.inbox('worker')).map((i) => i.taskId)).not.toContain(
          g.id('implementation'),
        );
        await g.ship('design');
        expect((await g.inbox('worker')).map((i) => i.taskId)).toContain(g.id('implementation'));
        await g.complete('implementation', false);
        expect((await g.inbox('worker')).map((i) => i.taskId)).not.toContain(g.id('original'));
        await g.ship('implementation');
        expect((await g.inbox('worker')).map((i) => i.taskId)).toContain(g.id('original'));
        expect(h.store.getTask(tenant, sibling.id)).toEqual(sibling);
        expect(h.store.listReviewsForTask(sibling.id)).toEqual(oldReviews);
        expect(
          h.store
            .getSharedRun(tenant, runId)!
            .coordination!.outcomes.find((o) => o.assignmentId === work.assignmentId),
        ).toMatchObject({ outcome: 'failed', attempt: 0 });
      } finally {
        await g.close();
      }
    },
    20000,
  );
  it.each(['http', 'mcp'] as const)(
    '%s bounded change uses retained planning bus delivery visible only to the current coordinator',
    async (transport) => {
      const g = await graphHarness(kind, transport);
      try {
        const request = await g.call('change_request', {
          ...envelope('retained-technical-control'),
          runId: g.runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Bounded design prerequisite request',
            affectedTaskIds: [g.id('original')],
            evidenceDigest: hash('retained change evidence'),
          },
        });
        expect(request.ok).toBe(true);
        const session = g.planning.session;
        const input = {
          contractVersion: '1.0',
          correlationId: 'actual-control-inbox',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          role: 'planner',
          limit: 100,
          waitMs: 0,
        };
        const first = await g.call('inbox', input, tokens.contributor);
        const notice = (first.body.deliveries as Array<Record<string, unknown>>).find(
          (i) => i.kind === 'change_request',
        );
        expect(notice).toMatchObject({
          changeRequestId: request.body.requestId,
          runId: g.runId,
          planningAttempt: g.planning.assignment.planningAttempt,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Bounded design prerequisite request',
            affectedTaskIds: [g.id('original')],
            evidenceDigest: hash('retained change evidence'),
          },
        });
        expect(Value.Check(sharedDefinition('ControlBusEnvelope'), notice)).toBe(true);
        expect((await g.call('inbox', input, tokens.contributor)).body.deliveries).toEqual(
          first.body.deliveries,
        );
        expect(
          (
            await g.call(
              'inbox',
              { ...input, sessionId: g.worker.sessionId, generation: g.worker.generation },
              tokens.other,
            )
          ).ok,
        ).toBe(false);
        const record = g.h.store
          .listCrewRecords(tenant, g.runId)
          .find((r) => r.key === request.body.requestId)!;
        expect(g.h.store.getMessage(tenant, String(record.payload.messageId))!.body).toMatchObject({
          kind: 'change_request',
          changeRequestId: request.body.requestId,
        });
      } finally {
        await g.close();
      }
    },
  );
  for (const transport of ['http', 'mcp'] as const) {
    it.each([
      'cycle',
      'missing',
      'foreign-target',
      'stale-revision',
      'wrong-token',
      'wrong-design',
      'wrong-registry',
      'wrong-subject',
    ] as const)(
      transport + ' %s amendment rejects before graph/bus/evidence effects',
      async (scenario) => {
        const g = await graphHarness(kind, transport);
        try {
          const { h, runId } = g;
          const request = await g.call('change_request', {
            ...envelope('rollback-request'),
            runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Only original task may gain prerequisites',
              affectedTaskIds: [g.id('original')],
              evidenceDigest: hash('rollback evidence'),
            },
          });
          const { tasks: _tasks, ...control } = g.planning.input;
          void _tasks;
          const input: Record<string, unknown> = {
            ...control,
            ...envelope('rollback-amend'),
            expectedRevision: h.store.getCrewRevision(tenant, runId),
            changeRequestId: request.body.requestId,
            newTasks: [g.task('design')],
            addDependencies: [{ taskId: g.id('original'), dependsOn: ['design'] }],
          };
          let token = tokens.contributor;
          if (scenario === 'cycle')
            input.newTasks = [
              g.task('design', ['implementation']),
              g.task('implementation', ['design']),
            ];
          if (scenario === 'missing')
            input.addDependencies = [{ taskId: g.id('original'), dependsOn: ['outside-run-id'] }];
          if (scenario === 'foreign-target')
            input.addDependencies = [{ taskId: g.id('sibling'), dependsOn: ['design'] }];
          if (scenario === 'stale-revision')
            input.expectedRevision = Number(input.expectedRevision) - 1;
          if (scenario === 'wrong-token') input.token = 'x'.repeat(43);
          if (scenario === 'wrong-design')
            input.designManifestDigest = hash('untrusted changed manifest');
          if (scenario === 'wrong-registry')
            input.expectedDesignRegistryRevision = Number(input.expectedDesignRegistryRevision) + 1;
          if (scenario === 'wrong-subject') token = tokens.other;
          const snapshot = () =>
            canonicalCrewPayload({
              tasks: h.store.listTasks(runId),
              run: h.store.getCrewRun(tenant, runId),
              metadata: h.store.getSharedRun(tenant, runId),
              records: h.store.listCrewRecords(tenant, runId),
              activity: h.store.listCrewActivity(runId),
              revision: h.store.getCrewRevision(tenant, runId),
              actors: h.store.listActors(tenant),
            });
          const before = snapshot(),
            response = await g.call('change_amend', input, token);
          expect(response.ok).toBe(false);
          expect([
            'BAD_REQUEST',
            'NOT_FOUND',
            'FORBIDDEN',
            'STALE_REVISION',
            'STALE_ASSIGNMENT',
            'DESIGN_NOT_ACCEPTED',
          ]).toContain(response.body.code);
          expect(snapshot()).toBe(before);
          expect(
            h.store.getSharedRequest(
              tenant,
              scenario === 'wrong-subject' ? 'other' : 'contributor',
              'change_amend',
              'rollback-amend',
            ),
          ).toBeUndefined();
        } finally {
          await g.close();
        }
      },
    );
    it(
      transport +
        ' valid exact replay survives unrelated revision but revoked current design cannot replay',
      async () => {
        const g = await graphHarness(kind, transport);
        try {
          const { h, runId } = g;
          const request = await g.call('change_request', {
            ...envelope('exact-request'),
            runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Bounded exact replay',
              affectedTaskIds: [g.id('original')],
              evidenceDigest: hash('exact evidence'),
            },
          });
          const { tasks: _tasks, ...control } = g.planning.input;
          void _tasks;
          const input = {
            ...control,
            ...envelope('exact-amend'),
            expectedRevision: h.store.getCrewRevision(tenant, runId),
            changeRequestId: request.body.requestId,
            newTasks: [g.task('design')],
            addDependencies: [{ taskId: g.id('original'), dependsOn: ['design'] }],
          };
          const first = await g.call('change_amend', input, tokens.contributor);
          expect(first.ok).toBe(true);
          await g.reconcile();
          await g.complete('sibling');
          const before = canonicalCrewPayload({
            tasks: h.store.listTasks(runId),
            records: h.store.listCrewRecords(tenant, runId),
            metadata: h.store.getSharedRun(tenant, runId),
            revision: h.store.getCrewRevision(tenant, runId),
          });
          expect((await g.call('change_amend', input, tokens.contributor)).body).toEqual(
            first.body,
          );
          h.acceptedDesigns[0]!.enabled = false;
          expect((await g.call('change_amend', input, tokens.contributor)).body.code).toBe(
            'DESIGN_NOT_ACCEPTED',
          );
          expect(
            canonicalCrewPayload({
              tasks: h.store.listTasks(runId),
              records: h.store.listCrewRecords(tenant, runId),
              metadata: h.store.getSharedRun(tenant, runId),
              revision: h.store.getCrewRevision(tenant, runId),
            }),
          ).toBe(before);
        } finally {
          await g.close();
        }
      },
    );
    it(
      transport +
        ' concurrent revisions serialize while identical unknown-result envelopes converge',
      async () => {
        const g = await graphHarness(kind, transport);
        try {
          const { h, runId } = g;
          const request = await g.call('change_request', {
            ...envelope('race-request'),
            runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Bounded atomic race',
              affectedTaskIds: [g.id('original')],
              evidenceDigest: hash('race evidence'),
            },
          });
          const { tasks: _tasks, ...control } = g.planning.input;
          void _tasks;
          const input = {
            ...control,
            ...envelope('race-amend'),
            expectedRevision: h.store.getCrewRevision(tenant, runId),
            changeRequestId: request.body.requestId,
            newTasks: [g.task('design')],
            addDependencies: [{ taskId: g.id('original'), dependsOn: ['design'] }],
          };
          const results = await Promise.all([
            g.call('change_amend', input, tokens.contributor),
            g.call('change_amend', { ...input, requestId: 'competing-amend' }, tokens.contributor),
          ]);
          expect(results.filter((r) => r.ok)).toHaveLength(1);
          expect(results.find((r) => !r.ok)!.body.code).toBe('STALE_REVISION');
          const winner = results[0]!.ok ? input : { ...input, requestId: 'competing-amend' };
          const [one, two] = await Promise.all([
            g.call('change_amend', winner, tokens.contributor),
            g.call('change_amend', winner, tokens.contributor),
          ]);
          expect(one.body).toEqual(two.body);
          expect(one.ok && two.ok).toBe(true);
          expect(h.store.listTasks(runId)).toHaveLength(4);
          expect(
            h.store.listCrewRecords(tenant, runId).filter((r) => r.kind === 'amendment'),
          ).toHaveLength(1);
        } finally {
          await g.close();
        }
      },
    );
    it(
      transport +
        ' owner decision waits only affected work; watch/reconcile cannot decide and accepted siblings cannot change',
      async () => {
        const g = await graphHarness(kind, transport);
        try {
          const { h, runId } = g;
          const requested = await g.call('change_request', {
            ...envelope('owner-only-request'),
            runId,
            blocker: {
              classification: 'authority_decision',
              reason: 'Operator consent within existing repository only',
              affectedTaskIds: [g.id('original')],
              evidenceDigest: hash('owner evidence'),
            },
          });
          expect(requested.ok).toBe(true);
          await g.complete('sibling');
          const { tasks: _tasks, ...control } = g.planning.input;
          void _tasks;
          const input = {
            ...control,
            ...envelope('pending-owner-amend'),
            expectedRevision: h.store.getCrewRevision(tenant, runId),
            changeRequestId: requested.body.requestId,
            newTasks: [g.task('design')],
            addDependencies: [{ taskId: g.id('original'), dependsOn: ['design'] }],
          };
          expect((await g.call('change_amend', input, tokens.contributor)).body.code).toBe(
            'FORBIDDEN',
          );
          h.shared.credentials[0]!.permissions = ['watch', 'reconcile'];
          const decision = {
            ...envelope('operator-only-decision'),
            runId,
            changeRequestId: requested.body.requestId,
            expectedRevision: h.store.getCrewRevision(tenant, runId),
            decision: 'approved',
            reason: 'Bounded authorization',
          };
          expect((await g.call('change_decide', decision)).body.code).toBe('FORBIDDEN');
          h.shared.credentials[0]!.permissions = ['operator', 'audit'];
          const approved = await g.call('change_decide', decision);
          expect(approved.ok).toBe(true);
          const forbidden = await g.call('change_request', {
            ...envelope('accepted-sibling-rewrite'),
            runId,
            blocker: {
              classification: 'in_scope_prerequisite',
              reason: 'Must not reopen acceptance',
              affectedTaskIds: [g.id('sibling')],
              evidenceDigest: hash('untrusted rewrite'),
            },
          });
          expect(forbidden.body.code).toBe('CONFLICT');
          expect(h.store.getTask(tenant, g.id('sibling'))!.state).toBe('completed');
          expect(h.store.listReviewsForTask(g.id('sibling'))).toHaveLength(1);
        } finally {
          await g.close();
        }
      },
    );
  }
  it.each(['http', 'mcp'] as const)(
    '%s recovered coordinator receives a fresh retained notice and explicitly retires prior-generation delivery',
    async (transport) => {
      const g = await graphHarness(kind, transport);
      try {
        const { h, runId } = g;
        const requested = await g.call('change_request', {
          ...envelope('takeover-notice'),
          runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Retain bounded prerequisite through control takeover',
            affectedTaskIds: [g.id('original')],
            evidenceDigest: hash('takeover notice proof'),
          },
        });
        const request = h.store
          .listCrewRecords(tenant, runId)
          .find((r) => r.key === requested.body.requestId)!;
        const status = (
          await g.call('status', { contractVersion: '1.0', correlationId: 'takeover-fence', runId })
        ).body;
        const old = g.planning.assignment;
        expect(
          (
            await g.call('recover', {
              ...envelope('component-control-recovery'),
              runId,
              assignmentId: old.assignmentId,
              expectedRevision: status.revision,
              expectedLeaseRevision: old.leaseRevision,
              proofKind: 'verified_stop',
              proofEvidenceDigest: hash('operator fixture verifies named component control stop'),
              note: 'Component authority test; actual supervisor stop is separately exercised',
            })
          ).ok,
        ).toBe(true);
        const newSession = (
          await g.call(
            'host_register',
            { ...registerInput('replacement-planner-session'), roles: ['planner'] },
            tokens.contributor,
          )
        ).body;
        const input = {
          contractVersion: '1.0',
          correlationId: 'replacement-discovery',
          scopeId: 'scope',
          sessionId: newSession.sessionId,
          generation: newSession.generation,
          role: 'planner',
          waitMs: 0,
          limit: 100,
        };
        const pending = (await g.call('inbox', input, tokens.contributor)).body.deliveries as Array<
            Record<string, unknown>
          >,
          invitation = pending.find((d) => d.kind === 'planning_request')!;
        const claimed = await g.call(
          'claim',
          {
            ...envelope('replacement-control-claim'),
            runId,
            sessionId: newSession.sessionId,
            generation: newSession.generation,
            kind: 'planning',
            processInstanceId: 'replacement-component-loop',
            invitationMessageId: invitation.messageId,
            expectedPlanningAttempt: invitation.planningAttempt,
            designReviewReceiptId: 'design',
          },
          tokens.contributor,
        );
        expect(claimed.ok).toBe(true);
        const resumed = (await g.call('inbox', input, tokens.contributor)).body.deliveries as Array<
            Record<string, unknown>
          >,
          notice = resumed.find((d) => d.kind === 'change_request')!;
        expect(notice.changeRequestId).toBe(requested.body.requestId);
        expect(notice.messageId).not.toBe(request.payload.messageId);
        expect(notice.planningAttempt).toBe(1);
        expect(
          h.store.getDeliveryForMessageAndRecipient(
            tenant,
            String(request.payload.messageId),
            h.store.getSharedRun(tenant, runId)!.coordination!.coordinatorActorId,
          )!.state,
        ).toBe('aged_out');
        expect(h.store.getMessage(tenant, String(request.payload.messageId))).toBeDefined();
      } finally {
        await g.close();
      }
    },
  );
  it('two actual HTTP coordinators serialize additive graph CAS and cross-connection exact replay', async () => {
    const g = await graphHarness(kind, 'http'),
      secondStore = kind === 'sqlite' ? new SqliteStore(g.h.dbPath) : g.h.store;
    let app: ReturnType<typeof buildApp> | undefined;
    try {
      const { h, runId } = g;
      app = buildApp(
        buildServices(
          h.services.config,
          secondStore,
          h.clock,
          new FakeSpawner(),
          new FakeWaker(),
          new FakeThreadResolver(),
          new FakeProjectResolver(),
        ),
      );
      await app.listen({ host: '127.0.0.1', port: 0 });
      const requested = await g.call('change_request', {
        ...envelope('two-instance-request'),
        runId,
        blocker: {
          classification: 'in_scope_prerequisite',
          reason: 'Same bounded atomic graph from two coordinators',
          affectedTaskIds: [g.id('original')],
          evidenceDigest: hash('two-instance CAS'),
        },
      });
      const { tasks: _tasks, ...control } = g.planning.input;
      void _tasks;
      const input = {
        ...control,
        ...envelope('instance-one-amend'),
        expectedRevision: h.store.getCrewRevision(tenant, runId),
        changeRequestId: requested.body.requestId,
        newTasks: [g.task('design')],
        addDependencies: [{ taskId: g.id('original'), dependsOn: ['design'] }],
      };
      const alternative = { ...input, requestId: 'instance-two-amend' };
      const [one, two] = await Promise.all([
        g.call('change_amend', input, tokens.contributor),
        wire({ ...h, app }, 'http', 'change_amend', alternative, tokens.contributor),
      ]);
      expect([one, two].filter((r) => r.ok)).toHaveLength(1);
      expect([one, two].find((r) => !r.ok)!.body.code).toBe('STALE_REVISION');
      const winner = one.ok ? input : alternative,
        replay = await wire({ ...h, app }, 'http', 'change_amend', winner, tokens.contributor);
      expect(replay.ok).toBe(true);
      expect(replay.body).toEqual(one.ok ? one.body : two.body);
      expect(secondStore.listTasks(runId)).toEqual(h.store.listTasks(runId));
      expect(secondStore.listTasks(runId)).toHaveLength(4);
      expect(
        secondStore.listCrewRecords(tenant, runId).filter((r) => r.kind === 'amendment'),
      ).toHaveLength(1);
    } finally {
      await app?.close();
      if (secondStore !== g.h.store) secondStore.close();
      await g.close();
    }
  });
  it.each(['http', 'mcp'] as const)(
    '%s failed released attempt exposes the current bounded blocker and evidence before a change request',
    async (transport) => {
      const g = await graphHarness(kind, transport);
      try {
        await g.complete('sibling');
        const assignment = await g.claim('original');
        const blocker = {
          classification: 'owner_decision',
          reason: 'Actual released attempt waiting on bounded owner input',
          affectedTaskIds: [String(assignment.taskId)],
          evidenceDigest: hash('released current evidence'),
        };
        const failed = await g.call(
          'outcome',
          {
            ...envelope('failed-current-blocker'),
            ...g.identity(assignment),
            outcome: 'failed',
            note: blocker.reason,
            evidenceDigest: blocker.evidenceDigest,
            blocker,
          },
          tokens.other,
        );
        expect(failed.ok).toBe(true);
        expect(failed.body).toMatchObject({
          state: 'failed',
          blocker,
          evidenceDigest: blocker.evidenceDigest,
        });
        const status = await g.call('status', {
          contractVersion: '1.0',
          correlationId: 'current-blocker-status',
          runId: g.runId,
        });
        expect(
          (status.body.tasks as Array<Record<string, unknown>>).find(
            (t) => t.taskId === assignment.taskId,
          ),
        ).toMatchObject({ blocker, evidenceDigest: blocker.evidenceDigest });
      } finally {
        await g.close();
      }
    },
  );
  it.each(['http', 'mcp'] as const)(
    '%s declining a technical prerequisite parks only affected work with a visible decision reason',
    async (transport) => {
      const g = await graphHarness(kind, transport);
      try {
        await g.complete('sibling');
        const request = await g.call('change_request', {
          ...envelope('declined-technical'),
          runId: g.runId,
          blocker: {
            classification: 'in_scope_prerequisite',
            reason: 'Technical prerequisite requires correction',
            affectedTaskIds: [g.id('original')],
            evidenceDigest: hash('decline evidence'),
          },
        });
        const decided = await g.call('change_decide', {
          ...envelope('actual-decline'),
          runId: g.runId,
          changeRequestId: request.body.requestId,
          expectedRevision: g.h.store.getCrewRevision(tenant, g.runId),
          decision: 'declined',
          reason:
            'Requested prerequisite does not resolve the dependency; operator guidance retained',
        });
        expect(decided.ok).toBe(true);
        expect(decided.body.revision).toBe(g.h.store.getCrewRevision(tenant, g.runId));
        await g.reconcile();
        expect(g.h.store.getTask(tenant, g.id('original'))!.state).toBe('needs_human');
        expect((await g.inbox('worker')).some((i) => i.taskId === g.id('original'))).toBe(false);
        const record = g.h.store
          .listCrewRecords(tenant, g.runId)
          .find((r) => r.kind === 'decision')!;
        expect(record.payload.reason).toContain('operator guidance retained');
        expect(g.h.store.getTask(tenant, g.id('sibling'))!.state).toBe('completed');
      } finally {
        await g.close();
      }
    },
  );
  for (const transport of ['http', 'mcp'] as const)
    it.each(['cycle', 'integration', 'no-integration'] as const)(
      transport +
        ' initial plan %s validation uses contracted Error and preserves all state before a valid control',
      async (scenario) => {
        const h = await githubHarness(kind);
        try {
          await h.bootstrap();
          await h.admit();
          const planner = await h.planning();
          const runId = String(planner.input.runId),
            invalid = structuredClone(planner.input);
          Object.assign(invalid, envelope('initial-validation-' + scenario));
          if (scenario === 'cycle') invalid.tasks[0]!.dependsOn = ['b'];
          if (scenario === 'integration') invalid.tasks[2]!.dependsOn = ['a'];
          if (scenario === 'no-integration') invalid.tasks.forEach((t) => (t.integration = false));
          const wake = vi.spyOn(h.services.wakeup, 'signal');
          const snapshot = () => {
            const metadata = h.store.getSharedRun(tenant, runId)!;
            return canonicalCrewPayload({
              revision: h.store.getCrewRevision(tenant, runId),
              tasks: h.store.listTasks(runId),
              metadata,
              records: h.store.listCrewRecords(tenant, runId),
              activity: h.store.listCrewActivity(runId),
              actors: h.store.listActors(tenant),
              mailbox: metadata.coordination!.invitations.map((i) => ({
                message: h.store.getMessage(tenant, i.messageId),
                delivery: h.store.getDeliveryForMessageAndRecipient(
                  tenant,
                  i.messageId,
                  i.mailboxActorId,
                ),
              })),
            });
          };
          const before = snapshot(),
            response = await wire(h, transport, 'plan', invalid, tokens.contributor);
          expect(response.ok).toBe(false);
          if ('status' in response) expect(response.status).toBe(400);
          expect(response.body.correlationId).toBe(invalid.correlationId);
          expect.soft(Value.Check(sharedDefinition('Error'), response.body)).toBe(true);
          expect.soft(response.body.code).toBe('BAD_REQUEST');
          expect(snapshot()).toBe(before);
          expect(wake).not.toHaveBeenCalled();
          expect(
            h.store.getSharedRequest(tenant, 'contributor', 'plan', invalid.requestId),
          ).toBeUndefined();
          const valid = await wire(h, transport, 'plan', planner.input, tokens.contributor);
          expect(valid.ok, JSON.stringify(valid.body)).toBe(true);
          expect(h.store.listTasks(runId)).toHaveLength(3);
          expect(wake).toHaveBeenCalled();
          wake.mockRestore();
        } finally {
          await h.close();
        }
      },
    );
  it.each(['http', 'mcp'] as const)(
    '%s a new active request after declined history exposes the current blocker and resumes bounded planning',
    async (transport) => {
      const g = await graphHarness(kind, transport);
      try {
        const oldBlocker = {
          classification: 'owner_decision',
          reason: 'Old declined blocker must remain history',
          affectedTaskIds: [g.id('original')],
          evidenceDigest: hash('old declined history'),
        };
        const old = await g.call('change_request', {
          ...envelope('old-blocker-request'),
          runId: g.runId,
          blocker: oldBlocker,
        });
        expect(
          (
            await g.call('change_decide', {
              ...envelope('old-blocker-decline'),
              runId: g.runId,
              changeRequestId: old.body.requestId,
              expectedRevision: g.h.store.getCrewRevision(tenant, g.runId),
              decision: 'declined',
              reason: 'Operator declines this old request',
            })
          ).ok,
        ).toBe(true);
        const blocker = {
          classification: 'in_scope_prerequisite',
          reason: 'Current corrected bounded prerequisite',
          affectedTaskIds: [g.id('original')],
          evidenceDigest: hash('current corrected evidence'),
        };
        const current = await g.call('change_request', {
          ...envelope('current-blocker-request'),
          runId: g.runId,
          blocker,
        });
        expect(current.ok).toBe(true);
        const status = (
          await g.call('status', {
            contractVersion: '1.0',
            correlationId: 'current-follow-up',
            runId: g.runId,
          })
        ).body;
        expect(
          (status.tasks as Array<Record<string, unknown>>).find(
            (t) => t.taskId === g.id('original'),
          )!.blocker,
        ).toEqual(blocker);
        const notice = (
          (
            await g.call(
              'inbox',
              {
                contractVersion: '1.0',
                correlationId: 'current-control-notice',
                scopeId: 'scope',
                sessionId: g.planning.session.sessionId,
                generation: g.planning.session.generation,
                role: 'planner',
                waitMs: 0,
                limit: 100,
              },
              tokens.contributor,
            )
          ).body.deliveries as Array<Record<string, unknown>>
        ).find((d) => d.kind === 'change_request')!;
        expect(notice).toMatchObject({
          changeRequestId: current.body.requestId,
          summary: blocker.reason,
        });
        const { tasks: _tasks, ...control } = g.planning.input;
        void _tasks;
        expect(
          (
            await g.call(
              'change_amend',
              {
                ...control,
                ...envelope('current-follow-up-amend'),
                expectedRevision: status.revision,
                changeRequestId: notice.changeRequestId,
                newTasks: [g.task('design')],
                addDependencies: [{ taskId: g.id('original'), dependsOn: ['design'] }],
              },
              tokens.contributor,
            )
          ).ok,
        ).toBe(true);
        const after = (
          await g.call('status', {
            contractVersion: '1.0',
            correlationId: 'resolved-current-follow-up',
            runId: g.runId,
          })
        ).body;
        expect(
          (after.tasks as Array<Record<string, unknown>>).find(
            (t) => t.taskId === g.id('original'),
          ),
        ).not.toHaveProperty('blocker');
        expect(
          g.h.store.listCrewRecords(tenant, g.runId).filter((r) => r.kind === 'request'),
        ).toHaveLength(2);
        expect(
          g.h.store.listCrewRecords(tenant, g.runId).find((r) => r.key === old.body.requestId)!
            .payload.blocker,
        ).toEqual(oldBlocker);
      } finally {
        await g.close();
      }
    },
  );
});
