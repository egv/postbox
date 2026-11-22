import { afterEach, beforeEach, expect, it } from 'vitest';
import { makeParityHarness, callToolExpectError, type ParityHarness } from './harness';
import { supervisionOperations } from '../../specs/029-owned-followthrough/schemas';

let harness: ParityHarness;
const actor = 'postbox-supervisor:thr_owner';
const headers = { 'x-postbox-actor': actor };
const endpoint = { runId: 'run', taskId: 'task', attempt: 0 };
const payloads = {
  query: {},
  resolve: {
    key: 'resolve',
    runId: 'run',
    eventId: 'event',
    expectedVersion: 1,
    disposition: 'handled',
    reason: 'done',
    evidence: ['receipt'],
  },
  link: {
    key: 'link',
    expectedProducerRevision: 0,
    expectedConsumerRevision: 0,
    sourceEventId: 'event',
    expectedSourceEventVersion: 1,
    producer: { ...endpoint, reviewId: 'review' },
    consumer: { ...endpoint, runId: 'consumer' },
    artifact: {
      repository: 'repo',
      producerWorkspace: 'source',
      consumerWorkspace: 'target',
      baseCommit: '0'.repeat(40),
      patchDigest: '0'.repeat(64),
      reviewEvidence: ['review'],
    },
  },
  advance: {
    key: 'advance',
    consumerRunId: 'run',
    handoffId: 'link',
    expectedVersion: 1,
    action: 'cancelled',
    reason: 'obsolete',
    evidence: ['receipt'],
  },
};

beforeEach(async () => {
  harness = await makeParityHarness();
});
afterEach(async () => {
  await harness.closeAll();
});

for (const [key, operation] of Object.entries(supervisionOperations)) {
  const payload = payloads[key as keyof typeof payloads];
  it(`HTTP exposes ${operation.path} and rejects an unproved caller`, async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: `/v1/crew/supervision/${operation.path}`,
      headers,
      payload,
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().code).toBe('FORBIDDEN');
  });
  it(`MCP exposes ${operation.mcp} and rejects an unproved caller`, async () => {
    const client = await harness.mcpFor({ actorId: actor, tenantId: 'default' });
    expect((await callToolExpectError(client, operation.mcp, payload)).code).toBe('FORBIDDEN');
  });
}

it('standalone required refuses before creating a run or actor', async () => {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/v1/crew/runs',
    headers,
    payload: {
      brief: 'offline fixture',
      workingContext: { repoPath: '/tmp', bbProject: 'offline' },
      supervision: 'required',
    },
  });
  expect(response.statusCode, response.body).toBe(403);
  expect(harness.services.store.listCrewRuns('default')).toEqual([]);
  expect(harness.services.store.getActor('default', actor)).toBeUndefined();
});
