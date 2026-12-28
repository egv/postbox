import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sharedCatalog, sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import { buildApp } from '../../src/http/app';
import { createMcpServer } from '../../src/mcp/server';
import { installPactQuestionProjection, pactHarness } from '../helpers/cross-crew-pact-059';
import { mcpResult, tenant, tokens } from '../helpers/shared-026';

type PactOperation = 'pact_propose' | 'pact_respond';

describe.each(['memory', 'sqlite'] as const)('%s pact transport parity', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  let app: ReturnType<typeof buildApp>;
  let connections: Array<{
    client: Client;
    server: ReturnType<typeof createMcpServer>;
    bearer: string | null;
  }>;

  beforeEach(async () => {
    h = await pactHarness(kind);
    app = buildApp(h.services);
    await app.ready();
    await h.service.webhooks.stop();
    connections = [];
  });
  afterEach(async () => {
    for (const { client, server } of connections ?? []) {
      await client.close();
      await server.close();
    }
    await app?.close();
    await h?.close();
  });

  async function pair(
    operation: PactOperation | 'status',
    input: object,
    status = 200,
    bearer: string | null = tokens.contributor,
    first: 'http' | 'mcp' = 'http',
  ) {
    const tool = sharedCatalog.find(({ name }) => name === `postbox_shared_${operation}`)!;
    let connection = connections.find((row) => row.bearer === bearer);
    if (!connection) {
      const server = createMcpServer(h.services, {
        tenantId: 'untrusted-context',
        actorId: null,
        sharedBearer: bearer ?? undefined,
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'pact-059', version: '1.0' });
      await client.connect(clientTransport);
      connection = { client, server, bearer };
      connections.push(connection);
    }
    const httpCall = () =>
      app.inject({
        method: 'POST',
        url: tool.http.path,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
        payload: input,
      });
    const client = connection.client;
    const mcpCall = () => mcpResult(client, operation, input as Record<string, unknown>);
    const [http, mcp] =
      first === 'http'
        ? ([await httpCall(), await mcpCall()] as const)
        : await (async () => {
            const result = await mcpCall();
            return [await httpCall(), result] as const;
          })();
    expect(http.statusCode, http.body).toBe(status);
    expect(mcp.isError).toBe(http.statusCode !== 200);
    expect(mcp.body).toEqual(http.json());
    return http.json<Record<string, unknown>>();
  }

  it.each(['http', 'mcp'] as const)(
    'proposes and accepts through %s first with one durable result across retries',
    async (first) => {
      const input = h.proposeInput();
      const proposed = (await pair(
        'pact_propose',
        input,
        200,
        tokens.contributor,
        first,
      )) as unknown as CrossCrewPact;
      expect(proposed).toMatchObject({ state: 'proposed', round: 1 });
      expect(conforms(sharedDefinition('CrossCrewPact'), proposed)).toBe(true);
      expect(h.store.listCrossCrewPacts(tenant, 'scope')).toHaveLength(1);
      const assignment = await h.claimResponse(proposed);
      const response = h.respondInput(proposed, assignment);
      const accepted = await pair('pact_respond', response, 200, tokens.contributor, first);
      expect(accepted).toMatchObject({ pactId: proposed.pactId, state: 'accepted', round: 1 });
      expect(await pair('pact_propose', input)).toEqual(proposed);
      expect(await pair('pact_respond', response)).toEqual(accepted);
      expect(h.store.listCrossCrewPacts(tenant, 'scope')).toHaveLength(1);
      for (const runId of [h.older, h.newer])
        expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
    },
  );

  it('uses the catalog schemas and rejects invalid wire input without any mutation', async () => {
    for (const operation of ['pact_propose', 'pact_respond'] as const) {
      const input =
        operation === 'pact_propose'
          ? h.proposeInput()
          : {
              ...h.respondInput({ pactId: 'missing', round: 1 } as CrossCrewPact, {
                ...h.newerAssignment,
                pactId: 'missing',
                pactRound: 1,
              }),
            };
      for (const patch of [
        { token: 'short' },
        { generation: -1 },
        { tenantId: 'shared:foreign' },
        { proposal: { kind: 'partition', terms: { reason: 'Bad', partitions: [], scopeId: 'x' } } },
      ])
        expect(await pair(operation, { ...input, ...patch }, 400)).toMatchObject({
          code: 'BAD_REQUEST',
          correlationId: input.correlationId,
        });
    }
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
  });

  it.each([null, 'invalid-token', tokens.operator])(
    'requires a current Planner credential for both operations (%s)',
    async (bearer) => {
      const input = h.proposeInput();
      expect(
        await pair('pact_propose', input, bearer === tokens.operator ? 403 : 401, bearer),
      ).toMatchObject({ code: bearer === tokens.operator ? 'FORBIDDEN' : 'UNAUTHENTICATED' });
      const proposed = (await h.service.execute(
        'pact_propose',
        tokens.contributor,
        input,
      )) as CrossCrewPact;
      const assignment = await h.claimResponse(proposed);
      expect(
        await pair(
          'pact_respond',
          h.respondInput(proposed, assignment),
          bearer === tokens.operator ? 403 : 401,
          bearer,
        ),
      ).toMatchObject({ code: bearer === tokens.operator ? 'FORBIDDEN' : 'UNAUTHENTICATED' });
      expect(h.store.getCrossCrewPact(tenant, 'scope', proposed.pactId)?.state).toBe('proposed');
    },
  );

  it('fences generation, process, assignment and token equally on both transports', async () => {
    const proposal = h.proposeInput();
    const before = h.store.getSharedRun(tenant, h.newer);
    for (const patch of [
      { generation: h.session.generation + 1 },
      { processInstanceId: 'another-process' },
      { assignmentId: 'another-assignment' },
      { token: 'X'.repeat(43) },
    ])
      expect(await pair('pact_propose', { ...proposal, ...patch }, 409)).toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
    expect(h.store.getSharedRun(tenant, h.newer)).toEqual(before);
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
    const proposed = (await pair('pact_propose', proposal)) as unknown as CrossCrewPact;
    const assignment = await h.claimResponse(proposed);
    const response = h.respondInput(proposed, assignment);
    for (const patch of [
      { generation: h.session.generation + 1 },
      { processInstanceId: 'another-process' },
      { assignmentId: h.newerAssignment.assignmentId },
      { token: 'X'.repeat(43) },
      { expectedState: 'countered', expectedRound: 2 },
    ])
      expect(await pair('pact_respond', { ...response, ...patch }, 409)).toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
    expect(h.store.getCrossCrewPact(tenant, 'scope', proposed.pactId)).toEqual(proposed);
  });

  it('rejects request-ID payload conflicts and fresh responses after the round closes', async () => {
    const input = h.proposeInput();
    const proposed = (await pair('pact_propose', input)) as unknown as CrossCrewPact;
    expect(
      await pair(
        'pact_propose',
        {
          ...input,
          proposal: {
            ...input.proposal,
            terms: { ...input.proposal.terms, reason: 'Changed request' },
          },
        },
        409,
      ),
    ).toMatchObject({ code: 'CONFLICT' });
    const assignment = await h.claimResponse(proposed);
    const response = h.respondInput(proposed, assignment);
    const accepted = await pair('pact_respond', response);
    expect(await pair('pact_respond', { ...response, action: 'reject' }, 409)).toMatchObject({
      code: 'CONFLICT',
    });
    expect(
      await pair('pact_respond', { ...response, requestId: 'stale-response' }, 409),
    ).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    expect(await pair('pact_respond', response)).toEqual(accepted);
    for (const runId of [h.older, h.newer])
      expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
  });

  it('isolates foreign scopes and rejects disabled grants without publishing invitations', async () => {
    const metadata = h.store.getSharedRun(tenant, h.older)!;
    h.store.putSharedRun({ ...metadata, scopeId: 'other-scope' });
    expect(await pair('pact_propose', h.proposeInput('foreign-scope'), 403)).toMatchObject({
      code: 'FORBIDDEN',
    });
    h.store.putSharedRun(metadata);
    const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    h.store.putSharedGrant({ ...grant, enabled: false });
    expect(await pair('pact_propose', h.proposeInput('disabled-grant'), 403)).toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
    expect(
      h.store
        .getSharedRun(tenant, h.older)!
        .coordination!.invitations.filter(({ kind }) => kind === 'coordination'),
    ).toEqual([]);
  });

  it('does not resolve a target from another tenant through HTTP or MCP context', async () => {
    const foreignTenant = 'shared:foreign';
    const foreignRunId = 'foreign-run';
    h.store.insertTenant({
      id: foreignTenant,
      name: 'Foreign collaboration',
      createdAt: h.clock.now().toISOString(),
    });
    h.store.insertCrewRun({
      ...h.store.getCrewRun(tenant, h.older)!,
      id: foreignRunId,
      tenantId: foreignTenant,
    });
    const metadata = {
      ...h.store.getSharedRun(tenant, h.older)!,
      tenantId: foreignTenant,
      runId: foreignRunId,
    };
    h.store.putSharedRun(metadata);
    const result = await pair(
      'pact_propose',
      {
        ...h.proposeInput('foreign-tenant'),
        targetRunId: foreignRunId,
      },
      404,
    );
    expect(result).toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(h.store.getSharedRun(foreignTenant, foreignRunId)).toEqual(metadata);
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
    expect(h.store.listCrossCrewPacts(foreignTenant, 'scope')).toEqual([]);
  });

  it('rolls back cyclic acceptance identically through HTTP and MCP', async () => {
    const now = h.clock.now().toISOString();
    const dependentTaskId = h.taskId(h.newer);
    const upstreamTaskId = h.taskId(h.older);
    const pact = (await pair('pact_propose', {
      ...h.proposeInput(),
      proposal: {
        kind: 'sequence',
        terms: {
          reason: 'Wait for schema',
          dependencies: [
            {
              dependentRunId: h.newer,
              dependentTaskId,
              upstreamRunId: h.older,
              upstreamTaskId,
              gitMode: 'wait_only',
            },
          ],
        },
      },
    })) as unknown as CrossCrewPact;
    const assignment = await h.claimResponse(pact);
    const response = h.respondInput(pact, assignment);
    h.store.putCrossCrewDependency({
      tenantId: tenant,
      scopeId: 'scope',
      depId: 'reverse-edge',
      dependentRunId: h.older,
      dependentTaskId: upstreamTaskId,
      upstreamRunId: h.newer,
      upstreamTaskId: dependentTaskId,
      gitMode: 'wait_only',
      state: 'waiting',
      createdAt: now,
      updatedAt: now,
    });
    const metadata = [h.older, h.newer].map((runId) => h.store.getSharedRun(tenant, runId));
    expect(await pair('pact_respond', response, 409)).toMatchObject({ code: 'CONFLICT' });
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toEqual(pact);
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toHaveLength(1);
    expect([h.older, h.newer].map((runId) => h.store.getSharedRun(tenant, runId))).toEqual(
      metadata,
    );
    expect(
      h.store.getSharedRequest(tenant, 'contributor', 'pact_respond', response.requestId),
    ).toBeUndefined();
    for (const runId of [h.older, h.newer])
      expect(h.store.listTaskDecisions(tenant, runId)).toEqual([]);
  });

  it('keeps observation and transport fencing available when a quarantined pact cannot expire', async () => {
    const pact = (await pair('pact_propose', h.proposeInput())) as unknown as CrossCrewPact;
    const assignment = await h.claimResponse(pact);
    const response = h.respondInput(pact, assignment);
    h.store.putSharedRun({
      ...h.store.getSharedRun(tenant, h.older)!,
      reconciliation: { blocked: 'repository_revoked', decisions: {} },
    });
    h.clock.advanceMs(Date.parse(pact.expiresAt) - h.clock.now().getTime() + 1);

    for (let pass = 0; pass < 2; pass++) {
      await expect(h.service.webhooks.runOnce()).resolves.toBeUndefined();
      expect(h.store.getSharedSession(tenant, h.session.sessionId)?.status).toBe('suspect');
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toEqual(pact);
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([]);
      for (const runId of [h.older, h.newer])
        expect(h.store.listTaskDecisions(tenant, runId)).toEqual([]);
      expect(await pair('pact_respond', response, 403)).toMatchObject({ code: 'FORBIDDEN' });
      expect(await pair('pact_propose', h.proposeInput(), 409)).toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
      await pair(
        'status',
        { contractVersion: '1.0', correlationId: 'unrelated-status', runId: h.newer },
        200,
        tokens.operator,
      );
    }
  });

  it.each(['offline', 'quota paused'] as const)(
    'automatically expires a pact with an %s peer and fences both response transports',
    async (availability) => {
      const pact = (await pair('pact_propose', h.proposeInput())) as unknown as CrossCrewPact;
      const assignment = await h.claimResponse(pact);
      const response = h.respondInput(pact, assignment);
      if (availability === 'offline') {
        const session = h.store.getSharedSession(tenant, h.session.sessionId)!;
        h.store.putSharedSession({ ...session, status: 'suspect' });
      } else {
        h.store.updateCrewRun({
          ...h.store.getCrewRun(tenant, h.older)!,
          state: 'paused',
          summary: { reason: 'provider_quota_hold' },
        });
      }
      h.clock.advanceMs(Date.parse(pact.expiresAt) - h.clock.now().getTime() + 1);
      await h.service.webhooks.runOnce();
      await h.service.webhooks.runOnce();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(await pair('pact_respond', response, 409)).toMatchObject({ code: 'STALE_ASSIGNMENT' });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toHaveLength(1);
      for (const runId of [h.older, h.newer]) {
        expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
        expect(h.store.getSharedRun(tenant, runId)!.questions ?? []).toEqual([]);
      }
      expect(
        h.store
          .getSharedRun(tenant, h.older)!
          .coordination!.assignments.find((row) => row.assignmentId === assignment.assignmentId)
          ?.state,
      ).toBe('completed');
    },
  );

  it.each(['http', 'mcp'] as const)(
    'projects exactly one owner question when escalating via %s and retrying through both transports',
    async (first) => {
      const { comments, labels } = installPactQuestionProjection(h.config);
      const pact = (await pair('pact_propose', h.proposeInput())) as unknown as CrossCrewPact;
      const assignment = await h.claimResponse(pact);
      const response = {
        ...h.respondInput(pact, assignment),
        action: 'escalate',
        escalation: {
          reason: 'Parents disagree',
          reasonCategory: 'architecture_or_schema_boundary',
          question: 'Which schema should both crews use?',
          impactedBoundary: 'Shared billing schema',
        },
      };
      const result = await pair('pact_respond', response, 200, tokens.contributor, first);
      expect(result).toMatchObject({ state: 'escalated' });
      for (let retry = 0; retry < 3; retry++)
        expect(await pair('pact_respond', response)).toEqual(result);
      const owner = h.store.getSharedRun(tenant, h.newer)!;
      expect(owner.questions).toHaveLength(1);
      expect(owner.projection!.intents.filter((row) => row.kind === 'question')).toHaveLength(1);
      const question = owner.questions![0]!;
      const projected = comments.filter((row) => row.id === question.questionCommentId);
      expect(projected).toHaveLength(1);
      for (const runId of [h.older, h.newer]) {
        const metadata = h.store.getSharedRun(tenant, runId)!;
        expect(metadata.ownerNeeded).toBe(true);
        expect(projected[0]!.body).toContain(`#${metadata.projection!.parentIssueNumber}`);
      }
      expect(labels.get(owner.projection!.parentIssueNumber)).toContain('needs-author');
      expect(
        comments.filter(
          (row) =>
            row.body.includes(response.escalation.question) && !row.body.includes(':dashboard'),
        ),
      ).toHaveLength(1);
    },
  );
});
