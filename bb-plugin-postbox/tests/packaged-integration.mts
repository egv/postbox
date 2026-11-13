/** Offline acceptance of actual dist/server.js. No live agents or shared data. */
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  appendFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi, JsonValue } from '@get-bb/plugin-sdk';
import { makeHarness } from '../../tests/helpers';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const directory = mkdtempSync(join(realpathSync(tmpdir()), 'postbox-026-packaged-'));
const priorEnvironment = {
  POSTBOX_DB: process.env.POSTBOX_DB,
  BB_CLI: process.env.BB_CLI,
  LISTENER_PROFILE: process.env.LISTENER_PROFILE,
  SHARED_CONFIG_FILE: process.env.SHARED_CONFIG_FILE,
};
const targetCalls = join(directory, 'forbidden-target-calls.jsonl');
const guard = join(directory, 'reject-target-bb.mjs');
const op = { tenantId: 'default', actorId: 'operator' };
let fake: Awaited<ReturnType<typeof makeHarness>> | undefined;
let external: ReturnType<typeof createFakePluginHost> | undefined;
let embedded: ReturnType<typeof createFakePluginHost> | undefined;
let releaseWrite = () => {};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('isolated harness deadline')), 5000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

try {
  // Fence the real CLI before even importing the candidate. Unexpected native
  // dispatch reaches only this owned rejecting executable, never a real host.
  writeFileSync(
    guard,
    '#!' +
      process.execPath +
      '\n' +
      "import {appendFileSync} from 'node:fs';appendFileSync(" +
      JSON.stringify(targetCalls) +
      ",JSON.stringify(process.argv.slice(2))+'\\n');process.exitCode=1;\n",
  );
  chmodSync(guard, 0o700);
  process.env.BB_CLI = guard;
  process.env.POSTBOX_DB = join(directory, 'external-synthetic.sqlite');
  process.env.LISTENER_PROFILE = 'legacy';
  delete process.env.SHARED_CONFIG_FILE;
  const packageRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
  const packagedServerPath = realpathSync(join(packageRoot, 'dist/server.js'));
  const enginePath = realpathSync(join(packageRoot, 'vendor/engine.mjs'));
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const packagedServerSha256 = hash(packagedServerPath),
    engineSha256 = hash(enginePath);
  if (process.env.POSTBOX_S8_EXPECTED_SERVER_SHA256)
    assert.equal(packagedServerSha256, process.env.POSTBOX_S8_EXPECTED_SERVER_SHA256);
  if (process.env.POSTBOX_S8_EXPECTED_ENGINE_SHA256)
    assert.equal(engineSha256, process.env.POSTBOX_S8_EXPECTED_ENGINE_SHA256);
  const { default: plugin } = (await import(
    new URL('../dist/server.js', import.meta.url).href
  )) as {
    default(bb: BbPluginApi): Promise<void>;
  };
  fake = await makeHarness();
  const address = await fake.app.listen({ host: '127.0.0.1', port: 0 });
  external = createFakePluginHost({
    pluginId: 'postbox',
    dataDir: join(directory, 'external'),
    settings: { engineBaseUrl: address, organizeCrewThreads: false, hideCrewThreads: false },
  });
  const syntheticProject = join(directory, 'synthetic-project');
  mkdirSync(syntheticProject);
  const run = await fake.services.crew.start(op, {
    brief: 'Synthetic packaged contract',
    workingContext: { repoPath: syntheticProject },
    config: { workerConcurrency: 2 },
  });
  const memberStore = fake.services.store;
  const member = (role: string) =>
    memberStore
      .listCrewMembers(run.id)
      .find(
        (value) => value.role === role && value.state !== 'dead' && value.state !== 'finished',
      )!;
  await fake.services.crew.submitPlan({ ...op, actorId: member('planner').id }, run.id, [
    { id: 'a', description: 'Original' },
    { id: 'b', description: 'Dependent', dependsOn: ['a'] },
    { id: 'c', description: 'Independent' },
  ]);
  const worker = member('worker');
  const task = fake.services.crew.claimTask({ ...op, actorId: worker.id }, run.id)!;
  await fake.services.crew.reportOutcome({ ...op, actorId: worker.id }, run.id, task.id, 'failed');
  await plugin(external.bb);
  const retry = {
    runId: run.id,
    taskId: task.id,
    guidance: ' Preserve accepted scope ',
    key: 'packaged-retry',
    expectedRevision: fake.services.store.getCrewRevision('default', run.id),
  };
  const first = await external.harness.behavior.callRpc('retryTask', retry);
  assert.ok(first && typeof first === 'object' && 'ok' in first && 'data' in first);
  assert.equal(first.ok, true);
  assert.deepEqual(await external.harness.behavior.callRpc('retryTask', retry), first);
  const httpReplay = await fake.app.inject({
    method: 'POST',
    url: `/v1/crew/runs/${run.id}/tasks/${encodeURIComponent(task.id)}/retry`,
    headers: { 'x-postbox-actor': 'postbox-panel' },
    payload: { guidance: retry.guidance, key: retry.key, expectedRevision: retry.expectedRevision },
  });
  assert.equal(
    httpReplay.statusCode,
    200,
    'native RPC must preserve the exact HTTP idempotency payload',
  );
  assert.deepEqual(httpReplay.json(), first.data);
  assert.equal(fake.services.store.getTask('default', task.id)!.attempt, task.attempt + 1);
  await assert.rejects(
    external.harness.behavior.callRpc('retryTask', {
      runId: retry.runId,
      taskId: retry.taskId,
      guidance: retry.guidance,
      key: retry.key,
    }),
  );
  const requested = await external.harness.behavior.callRpc('requestChange', {
    runId: run.id,
    key: 'packaged-decision',
    affectedTaskIds: [`${run.id}:c`],
    scopeRationale: 'Synthetic scope',
    reason: 'Owner decision',
    references: [],
    evidence: [],
    requiresDecision: true,
  });
  assert.ok(requested && typeof requested === 'object' && 'ok' in requested);
  assert.equal(requested.ok, true);
  await assert.rejects(
    external.harness.behavior.callRpc('requestChange', {
      runId: run.id,
      key: 'unknown-key',
      affectedTaskIds: [`${run.id}:c`],
      scopeRationale: 'Scope',
      reason: 'Reason',
      references: [],
      evidence: [],
      requiresDecision: true,
      extra: 'reject unknown input',
    }),
  );
  const conflict = await external.harness.behavior.callRpc('decideChange', {
    runId: run.id,
    requestId: 'packaged-decision',
    key: 'stale',
    expectedRevision: 0,
    decision: 'authorize',
    guidance: 'Scoped authority',
    affectedTaskIds: [`${run.id}:c`],
  });
  assert.ok(conflict && typeof conflict === 'object' && 'ok' in conflict && 'error' in conflict);
  assert.ok(conflict.error && typeof conflict.error === 'object' && 'status' in conflict.error);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.status, 409);
  const fresh = fake.services.crew.claimTask({ ...op, actorId: worker.id }, run.id)!;
  assert.equal(fresh.id, task.id);
  await fake.services.crew.reportOutcome(
    { ...op, actorId: worker.id },
    run.id,
    task.id,
    'completed',
  );
  const reviewer = member('reviewer');
  const stale = await external.harness.behavior.callAgentTool(
    'crew_submit_review',
    {
      taskId: task.id,
      decision: 'SHIP',
      feedback: 'Stale attempt',
      expectedAttempt: task.attempt,
    },
    { threadId: reviewer.bbThreadId! },
  );
  assert.equal(
    typeof stale === 'object' && stale !== null && 'isError' in stale && stale.isError,
    true,
  );
  assert.equal(fake.services.store.listReviewsForTask(task.id).length, 0);

  // A second host boots the actual bundled engine on disposable synthetic rows.
  // The only stored run is terminal, so it cannot dispatch a real member.
  const databasePath = join(directory, 'embedded.sqlite');
  const seed = new SqliteStore(databasePath);
  seed.insertCrewRun({ ...run, id: 'synthetic-terminal', state: 'done' });
  seed.insertCrewMember({
    ...worker,
    id: 'synthetic-member',
    crewRunId: 'synthetic-terminal',
    bbThreadId: 'synthetic-thread',
    state: 'finished',
  });
  seed.close();
  const defaults = makeThreadResponse();
  const thread = makeThreadResponse({
    id: 'synthetic-thread',
    title: 'postbox worker synthetic-terminal',
    visibility: 'visible',
    environmentId: 'synthetic-env',
    status: 'active',
    runtime: { ...defaults.runtime, displayStatus: 'active' },
  });
  let metadata: Record<string, JsonValue> = {};
  let blocked = false;
  const started = deferred();
  const barrier = deferred();
  releaseWrite = barrier.resolve;
  process.env.POSTBOX_DB = databasePath;
  embedded = createFakePluginHost({
    pluginId: 'postbox',
    dataDir: join(directory, 'embedded-host'),
    settings: { organizeCrewThreads: false, hideCrewThreads: true },
    sdk: {
      threads: {
        get: async () => thread,
        getPluginMetadata: async () => metadata,
        updatePluginMetadata: async (input: { set?: Record<string, JsonValue> }) => {
          metadata = { ...metadata, ...input.set };
          return metadata;
        },
        update: async (input: {
          title?: string | null;
          parentThreadId?: string | null;
          visibility?: 'hidden' | 'visible';
        }) => {
          if (blocked && input.visibility) {
            started.resolve();
            await barrier.promise;
          }
          Object.assign(thread, input);
          return thread;
        },
      },
    },
  });
  await plugin(embedded.bb);
  assert.equal(embedded.harness.inspection.sdk.callsTo('threads.update').length, 0);
  const entry = embedded.harness.logEntries.find((item) =>
    item.message.includes('postbox embedded engine listening at'),
  )!;
  const engineAddress = entry.message.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(engineAddress);
  await embedded.harness.behavior.setSettings({ organizeCrewThreads: true, hideCrewThreads: true });
  await embedded.harness.behavior.callRpc('previewFinishedCrewThreads', null);
  assert.equal(thread.visibility, 'hidden');
  thread.title = 'Manual title retained across handoff';
  thread.visibility = 'visible';
  const directGuidance = () =>
    fetch(`${engineAddress}/v1/crew/runs/synthetic-terminal/guidance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-postbox-actor': 'synthetic-observer' },
      body: JSON.stringify({ guidance: 'Synthetic direct activity bridge' }),
    });
  assert.equal((await directGuidance()).status, 202);
  await embedded.harness.behavior.callRpc('previewFinishedCrewThreads', null);
  assert.equal(thread.visibility, 'hidden');
  assert.equal(thread.title, 'Manual title retained across handoff');
  assert.ok(
    embedded.harness.inspection.sdk
      .callsTo('threads.updatePluginMetadata')
      .every(
        ([input]) =>
          input && typeof input === 'object' && 'pluginId' in input && input.pluginId === 'postbox',
      ),
  );

  thread.visibility = 'visible';
  blocked = true;
  await directGuidance();
  await deadline(started.promise);
  let disposed = false;
  const shutdown = embedded.harness.lifecycle.dispose().then(() => {
    disposed = true;
  });
  await Promise.resolve();
  assert.equal(disposed, false);
  assert.equal(
    (await fetch(`${engineAddress}/v1/crew/runs`, { headers: { 'x-postbox-actor': 'probe' } }))
      .status,
    200,
  );
  releaseWrite();
  await deadline(shutdown);
  await assert.rejects(fetch(`${engineAddress}/v1/crew/runs`));
  assert.equal(embedded.harness.inspection.sdk.callsTo('threads.spawn').length, 0);
  assert.equal(external.harness.inspection.sdk.callsTo('threads.spawn').length, 0);
  assert.equal(
    existsSync(targetCalls),
    false,
    'no embedded spawner/waker may reach even the rejecting target executable',
  );
  console.log(
    JSON.stringify({
      packagedServerPath,
      packagedServerSha256,
      enginePath,
      engineSha256,
      fixtureRoot: directory,
      packagedServer: 'passed',
      externalEngine: 'synthetic FakeSpawner/FakeWaker only',
      embeddedEngine: 'actual bundled engine; disposable terminal-only SQLite',
      retryReplay: 'same durable result; one attempt',
      nativeConflictStatus: 409,
      staleNativeReview: 'rejected; zero reviews inserted',
      directActivityBridge: 'observed native reconciliation',
      preferenceAndOwnership:
        'disabled startup, hidden before first write, manual title preserved, canonical postbox metadata',
      sdkLifecycle: 'actual SDK hook awaited begun native write before embedded HTTP closure',
      sdkAgentsSpawned: 0,
      liveEngineUsed: false,
      productionAdoption: false,
      realTargetCalls: 0,
      targetGuard: 'owned rejecting BB_CLI installed before candidate import',
      hostBoundary: 'actual SDK fake host only; no real host unload/legacy helper quiescence claim',
    }),
  );
} finally {
  releaseWrite();
  const cleanup = await Promise.allSettled([
    embedded?.harness.lifecycle.dispose(),
    external?.harness.lifecycle.dispose(),
    fake?.app.close(),
  ]);
  try {
    fake?.services.store.close();
  } finally {
    for (const [key, value] of Object.entries(priorEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const calls = existsSync(targetCalls)
      ? readFileSync(targetCalls, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    rmSync(directory, { recursive: true, force: true });
    assert.equal(existsSync(directory), false);
    if (process.env.POSTBOX_S8_PACKAGE_EVIDENCE)
      appendFileSync(
        process.env.POSTBOX_S8_PACKAGE_EVIDENCE,
        JSON.stringify({
          event: 'removed',
          root: directory,
          realTargetCalls: calls.length,
          guardedCalls: calls,
          cleanup: cleanup.map((r) => r.status),
        }) + '\n',
      );
    assert.equal(calls.length, 0, 'unexpected native target calls were blocked before execution');
  }
  for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
}
