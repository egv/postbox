/** Offline acceptance of actual dist/server.js. No live agents or shared data. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi, JsonValue } from '@get-bb/plugin-sdk';
import { makeHarness } from '../../tests/helpers';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import Database from 'better-sqlite3';
import type { FollowupView, HandoffView } from '../../src/domain/supervision';
import { startFakeCommittedService } from './committed-service';

const { default: plugin } = (await import(new URL('../dist/server.js', import.meta.url).href)) as {
  default(bb: BbPluginApi): Promise<void>;
};
const directory = mkdtempSync(join(tmpdir(), 'postbox-024-packaged-'));
const environmentKeys = ['POSTBOX_DB', 'POSTBOX_SPAWNER', 'BB_CLI'] as const;
const priorEnvironment = environmentKeys.map((key) => [key, process.env[key]] as const);
const op = { tenantId: 'default', actorId: 'operator' };
const fake = await makeHarness();
const address = await fake.app.listen({ host: '127.0.0.1', port: 0 });
const external = createFakePluginHost({
  pluginId: 'postbox', dataDir: join(directory, 'external'),
  settings: { engineBaseUrl: address, organizeCrewThreads: false, hideCrewThreads: false },
});
let embedded: ReturnType<typeof createFakePluginHost> | undefined;
let releaseDeadlineSend = () => {};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('isolated harness deadline')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

try {
  const run = await fake.services.crew.start(op, {
    brief: 'Synthetic packaged contract', workingContext: { repoPath: '/tmp/postbox-024-packaged-synthetic' },
    config: { workerConcurrency: 2 },
  });
  const member = (role: string) => fake.services.store.listCrewMembers(run.id)
    .find((value) => value.role === role && value.state !== 'dead' && value.state !== 'finished')!;
  await fake.services.crew.submitPlan({ ...op, actorId: member('planner').id }, run.id, [
    { id: 'a', description: 'Original' }, { id: 'b', description: 'Dependent', dependsOn: ['a'] },
    { id: 'c', description: 'Independent' },
  ]);
  const worker = member('worker');
  const task = fake.services.crew.claimTask({ ...op, actorId: worker.id }, run.id)!;
  await fake.services.crew.reportOutcome({ ...op, actorId: worker.id }, run.id, task.id, 'failed');
  await plugin(external.bb);
  await startFakeCommittedService(external);
  // 028: the actual packaged native tool carries a cap finding through correction.
  const recoveryRun = await fake.services.crew.start(op, {
    brief: 'Synthetic bounded review recovery', workingContext: { repoPath: directory },
    config: { workerConcurrency: 1, reviewIterationCap: 1 },
  });
  const recoveryMember = (role: string) => fake.services.store.listCrewMembers(recoveryRun.id)
    .find(value => value.role === role && ['active', 'spawning'].includes(value.state))!;
  const recoveryCaller = (role: string) => ({ ...op, actorId: recoveryMember(role).id });
  await fake.services.crew.submitPlan(recoveryCaller('planner'), recoveryRun.id, [{ id: 'fix', description: 'Correct reviewed defect' }]);
  const rejectedTask = fake.services.crew.claimTask(recoveryCaller('worker'), recoveryRun.id)!;
  await fake.services.crew.reportOutcome(recoveryCaller('worker'), recoveryRun.id, rejectedTask.id, 'completed', undefined, undefined, 0);
  await fake.services.crew.submitReview(recoveryCaller('reviewer'), recoveryRun.id, rejectedTask.id, 'NEEDS_WORK', 'Preserve existing registration before timezone lookup', 0);
  const pendingReview = fake.services.crew.getRunDetail(op, recoveryRun.id).reviewRecoveries[0]!;
  const recovered = await external.harness.behavior.callAgentTool('crew_recover_review', {
    taskId: rejectedTask.id, reviewId: pendingReview.reviewId, key: 'packaged-review-recovery', action: 'retry',
    expectedRevision: fake.services.store.getCrewRevision('default', recoveryRun.id), guidance: 'Correct ordering and prove exact registration replay',
  }, { threadId: recoveryMember('planner').bbThreadId! });
  assert.equal(typeof recovered, 'string');
  const corrected = fake.services.crew.claimTask(recoveryCaller('worker'), recoveryRun.id)!;
  assert.equal(corrected.reviewFeedback?.id, pendingReview.reviewId);
  assert.equal(corrected.attempt, 2);
  await fake.services.crew.reportOutcome(recoveryCaller('worker'), recoveryRun.id, corrected.id, 'completed', undefined, undefined, corrected.attempt);
  await fake.services.crew.submitReview(recoveryCaller('reviewer'), recoveryRun.id, corrected.id, 'SHIP', 'Regression passed', corrected.attempt);
  assert.equal(fake.services.store.getCrewRun('default', recoveryRun.id)!.state, 'done');
  const retry = { runId: run.id, taskId: task.id, guidance: ' Preserve accepted scope ', key: 'packaged-retry', expectedRevision: fake.services.store.getCrewRevision('default', run.id) };
  const first = await external.harness.behavior.callRpc('retryTask', retry);
  assert.ok(first && typeof first === 'object' && 'ok' in first && 'data' in first);
  assert.equal(first.ok, true);
  assert.deepEqual(await external.harness.behavior.callRpc('retryTask', retry), first);
  const httpReplay = await fake.app.inject({
    method: 'POST', url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/retry`,
    headers: { 'x-postbox-actor': 'postbox-panel' },
    payload: { guidance: retry.guidance, key: retry.key, expectedRevision: retry.expectedRevision },
  });
  assert.equal(httpReplay.statusCode, 200, 'native RPC must preserve the exact HTTP idempotency payload');
  assert.deepEqual(httpReplay.json(), first.data);
  assert.equal(fake.services.store.getTask('default', task.id)!.attempt, task.attempt + 1);
  await assert.rejects(external.harness.behavior.callRpc('retryTask', { runId: retry.runId, taskId: retry.taskId, guidance: retry.guidance, key: retry.key }));
  const requested = await external.harness.behavior.callRpc('requestChange', {
    runId: run.id, key: 'packaged-decision', affectedTaskIds: [`${run.id}:c`],
    scopeRationale: 'Synthetic scope', reason: 'Owner decision', references: [], evidence: [], requiresDecision: true,
  });
  assert.ok(requested && typeof requested === 'object' && 'ok' in requested);
  assert.equal(requested.ok, true);
  await assert.rejects(external.harness.behavior.callRpc('requestChange', {
    runId: run.id, key: 'unknown-key', affectedTaskIds: [`${run.id}:c`], scopeRationale: 'Scope',
    reason: 'Reason', references: [], evidence: [], requiresDecision: true, extra: 'reject unknown input',
  }));
  const conflict = await external.harness.behavior.callRpc('decideChange', {
    runId: run.id, requestId: 'packaged-decision', key: 'stale', expectedRevision: 0,
    decision: 'authorize', guidance: 'Scoped authority', affectedTaskIds: [`${run.id}:c`],
  });
  assert.ok(conflict && typeof conflict === 'object' && 'ok' in conflict && 'error' in conflict);
  assert.ok(conflict.error && typeof conflict.error === 'object' && 'status' in conflict.error);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.status, 409);
  const fresh = fake.services.crew.claimTask({ ...op, actorId: worker.id }, run.id)!;
  assert.equal(fresh.id, task.id);
  await fake.services.crew.reportOutcome({ ...op, actorId: worker.id }, run.id, task.id, 'completed');
  const reviewer = member('reviewer');
  const stale = await external.harness.behavior.callAgentTool('crew_submit_review', {
    taskId: task.id, decision: 'SHIP', feedback: 'Stale attempt', expectedAttempt: task.attempt,
  }, { threadId: reviewer.bbThreadId! });
  assert.equal(typeof stale === 'object' && stale !== null && 'isError' in stale && stale.isError, true);
  assert.equal(fake.services.store.listReviewsForTask(task.id).length, 0);

  // A second host boots the actual bundled engine on disposable synthetic rows.
  // All dispatches use FakeSpawner and repo resolution uses a private fixture.
  const databasePath = join(directory, 'embedded.sqlite');
  const seed = new SqliteStore(databasePath);
  seed.insertCrewRun({ ...run, id: 'synthetic-terminal', state: 'done' });
  seed.insertCrewMember({
    ...worker, id: 'synthetic-member', crewRunId: 'synthetic-terminal', bbThreadId: 'synthetic-thread', state: 'finished',
  });
  seed.close();
  const defaults = makeThreadResponse();
  const thread = makeThreadResponse({
    id: 'synthetic-thread', title: 'postbox worker synthetic-terminal', visibility: 'visible',
    environmentId: 'synthetic-env', status: 'active', runtime: { ...defaults.runtime, displayStatus: 'active' },
  });
  let metadata: Record<string, JsonValue> = {};
  const supervisor = { threadId: 'thr_packaged_owner', projectId: 'prj_packaged' };
  const deadlineOwner = { ...supervisor, threadId: 'thr_packaged_deadline_owner' };
  const resolver = join(directory, 'synthetic-thread-resolver');
  writeFileSync(resolver, `#!${process.execPath}\n` + [
    'const [, , scope, verb, thread, format] = process.argv;',
    `if (scope !== 'thread' || verb !== 'show' || !${JSON.stringify([supervisor.threadId, deadlineOwner.threadId])}.includes(thread) || format !== '--json') process.exit(37);`,
    `console.log(${JSON.stringify(JSON.stringify({ environment: { path: directory }, thread: { projectId: supervisor.projectId } }))});`,
  ].join('\n'), { mode: 0o700 });
  process.env.POSTBOX_DB = databasePath;
  process.env.POSTBOX_SPAWNER = 'none';
  process.env.BB_CLI = resolver;
  embedded = createFakePluginHost({
    pluginId: 'postbox', dataDir: join(directory, 'embedded-host'),
    settings: { organizeCrewThreads: false, hideCrewThreads: true },
    sdk: { threads: {
      send: async () => { throw new Error('Synthetic lost SDK send response'); },
      get: async ({ threadId }) => {
        if (threadId === thread.id) return thread;
        if (threadId === supervisor.threadId || threadId === deadlineOwner.threadId || threadId.startsWith('fake-thread-'))
          return makeThreadResponse({ id: threadId, projectId: supervisor.projectId });
        throw new Error('Synthetic roster has no organizer metadata');
      },
      getPluginMetadata: async () => metadata,
      updatePluginMetadata: async (input: { set?: Record<string, JsonValue> }) => { metadata = { ...metadata, ...input.set }; return metadata; },
      update: async (input: { title?: string | null; parentThreadId?: string | null; visibility?: 'hidden' | 'visible' }) => {
        Object.assign(thread, input);
        return thread;
      },
    } },
  });
  await plugin(embedded.bb);
  const preReady = await embedded.harness.behavior.callRpc('listRuns', null) as { ok: boolean; error?: { code: string } };
  assert.equal(preReady.error?.code, 'engineNotReady');
  const embeddedService = await startFakeCommittedService(embedded);
  assert.equal(embedded.harness.inspection.sdk.callsTo('threads.update').length, 0);
  const identity = await embedded.harness.behavior.callRpc('getRuntimeIdentity', { nonce: 'private_fixture_1234' }) as { ok: boolean; data?: { dataPath: string; nodeAbi: string } };
  assert.equal(identity.ok, true);
  assert.equal(identity.data?.dataPath, databasePath);
  assert.equal(identity.data?.nodeAbi, process.versions.modules);
  let engineAddress = '';
  const probeFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => { engineAddress = new URL(String(input)).origin; return probeFetch(input, init); };
  try { await embedded.harness.behavior.callRpc('listRuns', null); }
  finally { globalThis.fetch = probeFetch; }
  assert.match(engineAddress, /^http:\/\/127\.0\.0\.1:\d+$/);

  const native = embedded.harness.behavior.callAgentTool;
  const cli = embedded.harness.behavior.runCli;
  const readEngine = async <T,>(path: string): Promise<T> => {
    const response = await fetch(`${engineAddress}/v1${path}`, { headers: { 'x-postbox-actor': 'synthetic-observer' } });
    assert.equal(response.status, 200);
    return await response.json() as T;
  };
  const asJson = <T,>(result: unknown): T => {
    assert.equal(typeof result, 'string', JSON.stringify(result));
    return JSON.parse(result as string) as T;
  };
  const baseline = (await readEngine<unknown[]>('/crew/runs')).length;
  const argv = ['crew', 'synthetic CLI', '--repo', directory, '--project', supervisor.projectId];
  const refused = await cli([...argv, '--supervision', 'required'], supervisor);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr ?? '', /FORBIDDEN/);
  assert.equal((await readEngine<unknown[]>('/crew/runs')).length, baseline);
  assert.ok(!(await readEngine<Array<{ id: string }>>('/actors')).some(({ id }) => id === 'postbox-supervisor:thr_packaged_owner'));
  for (const extra of [[], ['--supervision', 'off']]) {
    const launched = await cli([...argv, ...extra], supervisor);
    assert.equal(launched.exitCode, 0);
    assert.match(launched.stdout ?? '', /supervision=unbound/);
  }

  let privateProof: string | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (String(input) === `${engineAddress}/v1/crew/runs/from-thread`) {
      const headers = new Headers(init?.headers);
      privateProof = headers.get('x-postbox-supervisor-proof');
      assert.equal(headers.get('x-postbox-actor'), 'postbox-supervisor:thr_packaged_owner');
      assert.equal(String(init?.body).includes(privateProof ?? 'no-private-proof'), false);
    }
    return originalFetch(input, init);
  };
  let producer: unknown;
  let consumer: unknown;
  try {
    producer = await native('postbox_start_crew', { brief: 'synthetic native producer', workers: 1 }, supervisor);
    consumer = await native('postbox_start_crew', { brief: 'synthetic native consumer', workers: 1, supervision: 'required' }, supervisor);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(typeof privateProof, 'string');
  const runId = (result: unknown) => {
    assert.equal(typeof result, 'string', JSON.stringify(result));
    assert.match(result as string, /supervision=supervised/);
    const id = (result as string).match(/Started crew run ([A-Z0-9]+)/)?.[1];
    assert.ok(id);
    return id;
  };
  const sourceRun = runId(producer);
  const consumerRun = runId(consumer);
  const memberCtx = async (id: string, role: string) => {
    const { members } = await readEngine<{ members: { role: string; bbThreadId: string | null }[] }>(`/crew/runs/${id}`);
    const threadId = members.findLast((item) => item.role === role)?.bbThreadId;
    assert.ok(threadId, `missing synthetic ${role} in ${id}: ${JSON.stringify(members)}`);
    return { ...supervisor, threadId };
  };
  const nativeQuery = async () => asJson<{
    followups: FollowupView[]; handoffs: HandoffView[]; runs: { id: string; revision: number }[];
  }>(await native('postbox_supervision', {}, supervisor));
  for (const id of [sourceRun, consumerRun]) {
    assert.match(String(await native('crew_submit_plan', { tasks: [{ id: 'work', description: 'synthetic' }] }, await memberCtx(id, 'planner'))), /Plan submitted/);
  }
  const memberQuery = await native('postbox_supervision', {}, await memberCtx(sourceRun, 'planner'));
  assert.equal(typeof memberQuery === 'object' && memberQuery !== null && 'isError' in memberQuery && memberQuery.isError, true);
  const claim = async (id: string) => asJson<{ id: string; attempt: number }>(await native('crew_claim_task', {}, await memberCtx(id, 'worker')));
  const sourceTask = await claim(sourceRun);
  const consumerTask = await claim(consumerRun);
  assert.match(String(await native('crew_report_outcome', { taskId: sourceTask.id, expectedAttempt: sourceTask.attempt, outcome: 'completed' }, await memberCtx(sourceRun, 'worker'))), /reported completed/);
  const reviewed = asJson<{ state: string }>(await native('crew_submit_review', {
    taskId: sourceTask.id, expectedAttempt: sourceTask.attempt, decision: 'SHIP', feedback: 'exact synthetic artifact',
  }, await memberCtx(sourceRun, 'reviewer')));
  assert.equal(reviewed.state, 'completed');
  assert.match(String(await native('crew_report_outcome', { taskId: consumerTask.id, expectedAttempt: consumerTask.attempt, outcome: 'failed' }, await memberCtx(consumerRun, 'worker'))), /reported failed/);
  const owned = await nativeQuery();
  assert.equal(owned.runs.length, 2);
  const sourceDuty = owned.followups.find(({ kind }) => kind === 'ship')!;
  assert.equal(sourceDuty.runId, sourceRun);
  const revision = (id: string) => owned.runs.find(({ id: value }) => value === id)!.revision;
  const linked = asJson<HandoffView>(await native('postbox_link_handoff', {
    key: 'packaged-link', expectedProducerRevision: revision(sourceRun), expectedConsumerRevision: revision(consumerRun),
    sourceEventId: sourceDuty.id, expectedSourceEventVersion: sourceDuty.version,
    producer: { runId: sourceRun, taskId: sourceTask.id, attempt: sourceTask.attempt, reviewId: sourceDuty.triggerId },
    consumer: { runId: consumerRun, taskId: consumerTask.id, attempt: consumerTask.attempt },
    artifact: { repository: 'synthetic', producerWorkspace: 'source', consumerWorkspace: 'target',
      baseCommit: 'a'.repeat(40), patchDigest: 'b'.repeat(64), reviewEvidence: ['synthetic review'] },
  }, supervisor));
  assert.equal(linked.stage, 'open');
  const cancelled = asJson<HandoffView>(await native('postbox_advance_handoff', {
    key: 'packaged-cancel', consumerRunId: consumerRun, handoffId: linked.id, expectedVersion: linked.version,
    action: 'cancelled', reason: 'cancel synthetic link', evidence: ['fixture'],
  }, supervisor));
  assert.equal(cancelled.stage, 'cancelled');
  const disposedDuty = asJson<FollowupView>(await native('postbox_resolve_followup', {
    key: 'packaged-resolve', runId: sourceRun, eventId: sourceDuty.id, expectedVersion: sourceDuty.version,
    disposition: 'handled', reason: 'fixture assessed', evidence: ['fixture'],
  }, supervisor));
  assert.equal(disposedDuty.status, 'handled');
  const sends = embedded.harness.inspection.sdk.callsTo('threads.send');
  assert.ok(sends.length > 0);
  const ownerWake = sends.find(([input]) => (input as { threadId?: string }).threadId === supervisor.threadId);
  assert.deepEqual(ownerWake?.[0], { threadId: supervisor.threadId, mode: 'auto', input: [{
    type: 'text', text: 'Postbox has a crew update. Use postbox_input_query or postbox_supervision to inspect your duties.', mentions: [],
  }] });
  assert.equal(sends.filter(([input]) => (input as { threadId?: string }).threadId === supervisor.threadId).length, 1);
  assert.equal(JSON.stringify({ producer, consumer, owned, linked, disposedDuty, sends, logs: embedded.harness.logEntries })
    .includes(privateProof!), false);
  // Exercise the real bundled grant path, not a direct service call.
  const approvalRun = await cli(['crew', 'synthetic approval', '--repo', directory, '--project', supervisor.projectId], supervisor);
  const approvalId = (approvalRun.stdout ?? '').match(/Started crew run ([A-Z0-9]+)/)?.[1];
  assert.ok(approvalId);
  await native('crew_submit_plan', { tasks: [{ id: 'accept', description: 'synthetic refusal' }] }, await memberCtx(approvalId, 'planner'));
  const refusedTask = await claim(approvalId);
  await native('crew_report_outcome', { taskId: refusedTask.id, expectedAttempt: 0, outcome: 'failed' }, await memberCtx(approvalId, 'worker'));
  const activity = await readEngine<Array<{ kind: string; id: string }>>(`/crew/runs/${approvalId}/activity`);
  const failure = activity.find(e => e.kind === 'task_failed')!;
  const approvalArgv = ['resolve-decision', approvalId, 'accept', failure.id, 'synthetic exact scope'];
  assert.equal((await cli(approvalArgv, supervisor)).exitCode, 1);
  await embedded.harness.behavior.setSettings({ workerDecisionApproval: `${supervisor.threadId}/${approvalId}/accept/${failure.id}`, organizeCrewThreads: true, hideCrewThreads: true });
  assert.match((await cli(approvalArgv, supervisor)).stdout ?? '', /Approval recorded/);
  assert.match((await cli(approvalArgv, supervisor)).stdout ?? '', /already consumed/);
  const reviewStart = await fetch(`${engineAddress}/v1/crew/runs`, {
    method: 'POST', headers: { 'x-postbox-actor': supervisor.threadId, 'content-type': 'application/json' },
    body: JSON.stringify({ brief: 'synthetic review approval', workingContext: { repoPath: directory, bbProject: supervisor.projectId }, config: { workerConcurrency: 1, reviewIterationCap: 1 } }),
  });
  assert.equal(reviewStart.status, 201);
  const { id: reviewRunId } = await reviewStart.json() as { id: string };
  await native('crew_submit_plan', { tasks: [{ id: 'rework', description: 'synthetic review task' }] }, await memberCtx(reviewRunId, 'planner'));
  const reviewedTask = await claim(reviewRunId);
  await native('crew_report_outcome', { taskId: reviewedTask.id, expectedAttempt: 0, outcome: 'completed' }, await memberCtx(reviewRunId, 'worker'));
  const parked = asJson<{ state: string; attempt: number }>(await native('crew_submit_review', {
    taskId: reviewedTask.id, expectedAttempt: 0, decision: 'NEEDS_WORK', feedback: 'independent synthetic review',
  }, await memberCtx(reviewRunId, 'reviewer')));
  assert.equal(parked.state, 'needs_human');
  assert.equal(parked.attempt, 1);
  const reviewRun = await readEngine<{ revision: number; reviewRecoveries: { reviewId: string }[] }>(`/crew/runs/${reviewRunId}`);
  const escalatedReview = asJson<{ state: string }>(await native('crew_recover_review', {
    taskId: reviewedTask.id, reviewId: reviewRun.reviewRecoveries[0]!.reviewId, key: 'escalate', expectedRevision: reviewRun.revision, action: 'escalate', guidance: 'exact operator review',
  }, await memberCtx(reviewRunId, 'planner')));
  assert.equal(escalatedReview.state, 'needs_human');
  const reviewArgs = ['reopen-review', reviewRunId, 'rework', '1', 'synthetic reviewed scope'];
  assert.equal((await cli(reviewArgs, supervisor)).exitCode, 1);
  await embedded.harness.behavior.setSettings({ reviewReopenApproval: `${supervisor.threadId}/${reviewRunId}/rework/1` });
  assert.match((await cli(reviewArgs, supervisor)).stdout ?? '', /Approval recorded/);
  assert.match((await cli(reviewArgs, supervisor)).stdout ?? '', /already consumed/);
  assert.equal((await cli([...reviewArgs.slice(0, 4), 'changed review scope'], supervisor)).exitCode, 1);
  const preview = await embedded.harness.behavior.callRpc('previewFinishedCrewThreads', null) as { ok: boolean };
  const cleanup = await embedded.harness.behavior.callRpc('cleanupFinishedCrewThreads', null) as { ok: boolean; error?: { message: string } };
  assert.equal(preview.ok, true);
  assert.equal(cleanup.ok, false);
  assert.match(cleanup.error?.message ?? '', /companion/);
  assert.equal(thread.visibility, 'visible');
  assert.equal(embedded.harness.inspection.sdk.callsTo('threads.update').length, 0);
  assert.equal(embedded.harness.inspection.sdk.callsTo('threads.updatePluginMetadata').length, 0);

  // The actual packaged SDK send has no AbortSignal. Its original promise must
  // stay reserved beyond the real ten-second observation deadline and disposal.
  const sdkSendStarted = deferred();
  const sdkSendRelease = deferred();
  releaseDeadlineSend = sdkSendRelease.resolve;
  let sdkSendSettled = false;
  let deadlineOwnerCalls = 0;
  embedded.harness.sdk.stub('threads.send', async (input: { threadId: string }) => {
    if (input.threadId !== deadlineOwner.threadId) throw new Error('Synthetic lost SDK send response');
    deadlineOwnerCalls += 1;
    sdkSendStarted.resolve();
    await sdkSendRelease.promise;
    sdkSendSettled = true;
    return {};
  });
  const askDeadlineQuestion = async (key: string) => {
    const id = runId(await native('postbox_start_crew', {
      brief: 'Synthetic packaged deadline hold', workers: 1, supervision: 'required',
    }, deadlineOwner));
    const detail = await readEngine<{ revision: number }>(`/crew/runs/${id}`);
    const asked = asJson<{ item: { itemId: string } }>(await native('crew_input_ask', {
      runId: id, key, expectedRevision: detail.revision, scope: { phase: 'planning' },
      category: 'technical', question: 'Synthetic deadline question', references: [],
    }, await memberCtx(id, 'planner')));
    return { runId: id, itemId: asked.item.itemId };
  };
  const firstDeadline = await askDeadlineQuestion('packaged-deadline-one');
  await deadline(sdkSendStarted.promise);
  await new Promise(resolve => setTimeout(resolve, 10_150));
  assert.equal(sdkSendSettled, false);
  const deadlineDelivery = async (item: { runId: string; itemId: string }) => {
    const queried = asJson<{ items: Array<{ item: { delivery: { question: { state: string; attempts: number } } } }> }>(
      await native('postbox_input_query', item, deadlineOwner));
    return queried.items[0]!.item.delivery.question;
  };
  assert.deepEqual(await deadlineDelivery(firstDeadline), { state: 'blocked', attempts: 1, rearmed: false, nextDue: null });
  const secondDeadline = await askDeadlineQuestion('packaged-deadline-two');
  assert.deepEqual(await deadlineDelivery(secondDeadline), { state: 'blocked', attempts: 0, rearmed: false, nextDue: null });
  assert.equal(deadlineOwnerCalls, 1);

  const prepare = Database.prototype.prepare;
  let prepareCalls = 0;
  const observedPrepare = new Proxy(prepare, {
    apply(target, receiver, args) {
      prepareCalls += 1;
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    Database.prototype.prepare = observedPrepare;
    const current = await readEngine<{ id: string }>(`/crew/runs/${secondDeadline.runId}`);
    assert.equal(current.id, secondDeadline.runId);
    assert.ok(prepareCalls > 0, 'the live packaged engine must use the observed SQLite driver');
  } finally { Database.prototype.prepare = prepare; }

  embeddedService.controller.abort();
  await deadline(embeddedService.done);
  await assert.rejects(fetch(`${engineAddress}/v1/crew/runs`));
  const reopened = new SqliteStore(databasePath);
  try {
    const persisted = [sourceRun, consumerRun].flatMap((id) => reopened.listSupervisionRecords('default', { runId: id }));
    assert.ok(persisted.some((record) => record.kind === 'command' && record.operation === 'resolve'));
    assert.equal(JSON.stringify(persisted).includes(privateProof!), false);
    assert.equal(reopened.listCrewActivity(reviewRunId).filter(e => e.kind === 'task_reopened').length, 1);
    assert.equal(reopened.listReviewsForTask(reviewedTask.id).length, 1);
  } finally { reopened.close(); }
  assert.equal(sdkSendSettled, false);
  prepareCalls = 0;
  try {
    Database.prototype.prepare = observedPrepare;
    releaseDeadlineSend();
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    assert.equal(sdkSendSettled, true);
    assert.equal(deadlineOwnerCalls, 1);
    assert.equal(prepareCalls, 0);
  } finally { Database.prototype.prepare = prepare; }
  assert.equal(embedded.harness.inspection.sdk.callsTo('threads.spawn').length, 0);
  assert.equal(external.harness.inspection.sdk.callsTo('threads.spawn').length, 0);
  console.log(JSON.stringify({
    packagedServer: 'passed', externalEngine: 'synthetic FakeSpawner/FakeWaker only',
    embeddedEngine: 'actual bundled engine; disposable SQLite, FakeSpawner, NoopWaker and synthetic resolver executable',
    retryReplay: 'same durable result; one attempt', nativeConflictStatus: 409,
    staleNativeReview: 'rejected; zero reviews inserted',
    preferenceAndOwnership: 'read-only preview, cleanup refused, no embedded organizer writes when preferences true',
    sdkLifecycle: 'committed startup and abort drained before embedded HTTP closure',
    operatorApproval: 'both real bundled CLI exact grants, durable continuation, and scope-preserving replay',
    nativeSupervision: 'private SDK origin bound; member refused; all four native operator tools exercised; actor-only receipts; no proof leakage',
    cliSupervision: 'forwarded context refuses required without writes; auto and off are unbound',
    supervisorWake: 'actual SDK send seam in auto mode, synthetic lost response',
    inputDeadline: 'actual ten-second timer; unresolved SDK promise holds two duties through disposal; late settlement makes zero SQLite prepare calls',
    sdkAgentsSpawned: 0, liveEngineUsed: false, productionAdoption: false,
  }));
} finally {
  releaseDeadlineSend();
  await embedded?.harness.lifecycle.dispose();
  await external.harness.lifecycle.dispose();
  await fake.app.close();
  for (const [key, value] of priorEnvironment) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
}
