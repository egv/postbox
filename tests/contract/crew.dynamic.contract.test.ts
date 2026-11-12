import { afterEach, expect, it } from 'vitest';
import { makeParityHarness, callTool, type ParityHarness } from './harness';

let h: ParityHarness;
afterEach(async () => {
  await h?.closeAll();
});
it('exposes equivalent structured request creation over HTTP and MCP', async () => {
  h = await makeParityHarness();
  const op = { tenantId: 'default', actorId: 'operator' };
  const run = await h.services.crew.start(op, {
    brief: 'bounded scope',
    workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
  });
  const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
    { id: 'work', description: 'work' },
    { id: 'work2', description: 'work2' },
  ]);
  const payload = {
    key: 'request-http',
    affectedTaskIds: [`${run.id}:work`],
    scopeRationale: 'explicit parity',
    reason: 'missing prerequisite',
    references: [],
    evidence: [],
    requiresDecision: false,
  };
  const http = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${run.id}/change-requests`,
    headers: { 'x-postbox-actor': 'operator' },
    payload,
  });
  expect(http.statusCode).toBe(200);
  const mcp = await h.mcpFor(op);
  const viaMcp = await callTool<{ id: string }>(mcp, 'postbox_crew_request_change', {
    crewRunId: run.id,
    ...payload,
    key: 'request-mcp',
    affectedTaskIds: [`${run.id}:work2`],
  });
  expect(viaMcp.id).toBeTruthy();
  const patch = {
    key: 'patch-http',
    requestId: 'request-http',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    assessment: { inScope: true, rationale: 'bounded' },
    tasks: [{ id: `${run.id}:design1`, description: 'design' }],
    edges: [{ taskId: `${run.id}:work`, dependsOn: `${run.id}:design1` }],
  };
  const httpPatch = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${run.id}/amendments`,
    headers: { 'x-postbox-actor': planner.id },
    payload: patch,
  });
  expect(httpPatch.statusCode).toBe(200);
  expect(httpPatch.json().revision).toBe(h.services.store.getCrewRevision('default', run.id));
  const plannerMcp = await h.mcpFor({ tenantId: 'default', actorId: planner.id });
  const mcpPatch = await callTool<{ revision: number }>(plannerMcp, 'postbox_crew_amend_graph', {
    crewRunId: run.id,
    ...patch,
    key: 'patch-mcp',
    requestId: 'request-mcp',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    tasks: [{ id: `${run.id}:design2`, description: 'design' }],
    edges: [{ taskId: `${run.id}:work2`, dependsOn: `${run.id}:design2` }],
  });
  expect(mcpPatch.revision).toBe(h.services.store.getCrewRevision('default', run.id));
  expect(h.services.store.getTask('default', `${run.id}:work2`)?.dependsOn).toEqual([
    `${run.id}:design2`,
  ]);
});

it('rejects extra and malformed fields identically over HTTP and MCP without changing a claim', async () => {
  h = await makeParityHarness();
  const op = { tenantId: 'default', actorId: 'operator' };
  const run = await h.services.crew.start(op, {
    brief: 'validate',
    workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
  });
  const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
    { id: 'work', description: 'work' },
  ]);
  const worker = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'worker')!;
  const task = h.services.crew.claimTask({ tenantId: 'default', actorId: worker.id }, run.id)!;
  const mcp = await h.mcpFor({ tenantId: 'default', actorId: worker.id });
  for (const blocker of [
    { kind: 'technical_dependency', reason: 'x', references: [], evidence: [], grantScope: true },
    { kind: 'technical_dependency', reason: 'x', references: 'invalid', evidence: [] },
  ]) {
    const payload = { outcome: 'failed', blocker };
    const http = await h.app.inject({
      method: 'POST',
      url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/outcome`,
      headers: { 'x-postbox-actor': worker.id },
      payload,
    });
    expect(http.statusCode).toBe(400);
    const result = await mcp.callTool({
      name: 'postbox_crew_report_outcome',
      arguments: { crewRunId: run.id, taskId: task.id, ...payload },
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).code).toBe(
      'INVALID_BODY',
    );
  }
  expect(h.services.store.getTask('default', task.id)?.state).toBe('claimed');
  const invalid = {
    key: 'patch',
    requestId: 'r',
    expectedRevision: 1,
    assessment: { inScope: true, rationale: 'x' },
    tasks: [{ id: 'x', description: 'x', injected: true }],
    edges: [],
  };
  const http = await h.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${run.id}/amendments`,
    headers: { 'x-postbox-actor': planner.id },
    payload: invalid,
  });
  expect(http.statusCode).toBe(400);
  const plannerMcp = await h.mcpFor({ tenantId: 'default', actorId: planner.id });
  const result = await plannerMcp.callTool({
    name: 'postbox_crew_amend_graph',
    arguments: { crewRunId: run.id, ...invalid },
  });
  expect(result.isError).toBe(true);
  expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).code).toBe(
    'INVALID_BODY',
  );
});

it('resolves authorize and decline decisions with HTTP/MCP parity, authorization and idempotency', async () => {
  h = await makeParityHarness();
  const op = { tenantId: 'default', actorId: 'operator' };
  const run = await h.services.crew.start(op, {
    brief: 'decisions',
    workingContext: { repoPath: '/tmp/repo', isolation: 'shared' },
  });
  const planner = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  await h.services.crew.submitPlan({ tenantId: 'default', actorId: planner.id }, run.id, [
    { id: 'a', description: 'a' },
    { id: 'b', description: 'b' },
    { id: 'c', description: 'c' },
    { id: 'd', description: 'd' },
  ]);
  const worker = h.services.store.listCrewMembers(run.id).find((m) => m.role === 'worker')!;
  const common = {
    scopeRationale: 'uncertain',
    reason: 'decision',
    references: [],
    evidence: [],
    requiresDecision: true,
  };
  await h.services.crew.requestChange(op, run.id, {
    ...common,
    key: 'r1',
    affectedTaskIds: [`${run.id}:a`],
  });
  await h.services.crew.requestChange(op, run.id, {
    ...common,
    key: 'r2',
    affectedTaskIds: [`${run.id}:b`],
  });
  await h.services.crew.requestChange(op, run.id, {
    ...common,
    key: 'r3',
    affectedTaskIds: [`${run.id}:c`],
  });
  await h.services.crew.requestChange(op, run.id, {
    ...common,
    key: 'r4',
    affectedTaskIds: [`${run.id}:d`],
  });
  const body = {
    key: 'd1',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'authorize',
    guidance: 'approved',
    affectedTaskIds: [`${run.id}:a`],
  };
  const url = `/v1/crew/runs/${run.id}/change-requests/r1/decision`;
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url,
        headers: { 'x-postbox-actor': worker.id },
        payload: body,
      })
    ).statusCode,
  ).toBe(403);
  const http = await h.app.inject({
    method: 'POST',
    url,
    headers: { 'x-postbox-actor': 'operator' },
    payload: body,
  });
  expect(http.statusCode).toBe(200);
  expect(http.json().status).toBe('pending');
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url,
        headers: { 'x-postbox-actor': 'operator' },
        payload: body,
      })
    ).json(),
  ).toEqual(http.json());
  const mcp = await h.mcpFor(op);
  const input = {
    crewRunId: run.id,
    requestId: 'r2',
    key: 'd2',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'decline',
    guidance: 'declined',
    affectedTaskIds: [`${run.id}:b`],
  };
  const result = await callTool<{ status: string; revision: number }>(
    mcp,
    'postbox_crew_decide_change',
    input,
  );
  expect(result.status).toBe('declined');
  expect(await callTool(mcp, 'postbox_crew_decide_change', input)).toEqual(result);
  const mcpAuthorize = {
    ...input,
    requestId: 'r3',
    key: 'd3',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'authorize',
    guidance: 'approved',
    affectedTaskIds: [`${run.id}:c`],
  };
  const authorized = await callTool<{ status: string }>(
    mcp,
    'postbox_crew_decide_change',
    mcpAuthorize,
  );
  expect(authorized.status).toBe('pending');
  expect(await callTool(mcp, 'postbox_crew_decide_change', mcpAuthorize)).toEqual(authorized);
  const httpDecline = {
    key: 'd4',
    expectedRevision: h.services.store.getCrewRevision('default', run.id),
    decision: 'decline',
    guidance: 'declined',
    affectedTaskIds: [`${run.id}:d`],
  };
  const declineUrl = `/v1/crew/runs/${run.id}/change-requests/r4/decision`;
  const declined = await h.app.inject({
    method: 'POST',
    url: declineUrl,
    headers: { 'x-postbox-actor': 'operator' },
    payload: httpDecline,
  });
  expect(declined.json().status).toBe('declined');
  expect(
    (
      await h.app.inject({
        method: 'POST',
        url: declineUrl,
        headers: { 'x-postbox-actor': 'operator' },
        payload: httpDecline,
      })
    ).json(),
  ).toEqual(declined.json());
  const invalid = await mcp.callTool({
    name: 'postbox_crew_decide_change',
    arguments: { ...input, key: 'd3', extra: true },
  });
  expect(invalid.isError).toBe(true);
  expect(JSON.parse((invalid.content as Array<{ text: string }>)[0]!.text).code).toBe(
    'INVALID_BODY',
  );
  const memberMcp = await h.mcpFor({ tenantId: 'default', actorId: worker.id });
  const forbidden = await memberMcp.callTool({
    name: 'postbox_crew_decide_change',
    arguments: { ...input, key: 'd4' },
  });
  expect(JSON.parse((forbidden.content as Array<{ text: string }>)[0]!.text).code).toBe(
    'FORBIDDEN',
  );
});
