/** Private production bundle and durable engine, public fakeSDK seams only. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { OrdinaryExecution } from '../../specs/031-advisor-council/ordinary-schemas';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
const { default: plugin } = (await import(new URL('../dist/server.js', import.meta.url).href)) as {
  default(bb: BbPluginApi): Promise<void>;
};
const directory = mkdtempSync(join(tmpdir(), 'postbox-031-ordinary-bundle-'));
const oldDb = process.env.POSTBOX_DB,
  oldSpawner = process.env.POSTBOX_SPAWNER;
const dbPath = join(directory, 'engine.sqlite');
process.env.POSTBOX_DB = dbPath;
delete process.env.POSTBOX_SPAWNER;
mkdirSync(join(directory, '.postbox'));
writeFileSync(
  join(directory, '.postbox', 'crew.yaml'),
  'consultations:\n  advisors:\n    a:\n      provider: fake-a\n      model: fixture-model\n      reasoningLevel: high\n    b:\n      provider: fake-b\n      model: fixture-model\n      reasoningLevel: high\n  council: [a, b]\n',
);
const source = join(directory, 'source.ts');
writeFileSync(source, 'source retained');
const sourceBytes = readFileSync(source);
const context = { threadId: 'operator', projectId: 'project' };
const profileAnalysis = {
  recommendation: 'keep bounded work',
  evidence: [{ claim: 'Pinned', sources: ['source.ts:1'] }],
  assumptions: [],
  risks: [],
  confidence: { level: 'high', reason: 'fixture' },
  challengeClaims: [],
  ownerDecisions: [],
  changeMyMind: [],
};
let host: ReturnType<typeof createFakePluginHost> | undefined;
const tokens = new Map<string, string>();
const passes = new Map<string, number>();
const prompts: string[] = [];
const tokenFrom = (text: string) => /Copy this token: ([^\n]+)/.exec(text)![1]!;
const parse = (value: unknown): OrdinaryExecution => {
  assert.equal(typeof value, 'string', JSON.stringify(value));
  return JSON.parse(value as string) as OrdinaryExecution;
};
let retained: OrdinaryExecution | undefined;
try {
  for (const boot of [1, 2]) {
    host = createFakePluginHost({
      pluginId: 'postbox',
      dataDir: join(directory, 'fake-host-' + boot),
      settings: {
        engineBaseUrl: '',
        consultationHostId: 'engine-host',
        organizeCrewThreads: false,
        hideCrewThreads: false,
      },
    });
    const sdk = host.harness.sdk;
    sdk.stub('environments.get', async () => ({
      id: 'env',
      hostId: 'engine-host',
      projectId: 'project',
      path: directory,
      status: 'ready',
      lifecycle: { phase: 'active' },
    }));
    sdk.stub('providers.list', async () => [
      { id: 'fake-a', available: true },
      { id: 'fake-b', available: true },
    ]);
    sdk.stub('projects.defaultExecutionOptions', async () => null);
    sdk.stub('providers.models', async () => ({
      models: [
        { model: 'fixture-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      ],
    }));
    sdk.stub('threads.defaultExecutionOptions', async () => ({
      model: 'fixture-model',
      reasoningLevel: 'high',
    }));
    sdk.stub('threads.get', async (args: never) => {
      const { threadId } = args as { threadId: string };
      return makeThreadResponse({
        id: threadId,
        projectId: 'project',
        environmentId: 'env',
        providerId: threadId.endsWith('a') ? 'fake-a' : 'fake-b',
        status: 'idle',
        runtime: { displayStatus: 'idle' },
        updatedAt: passes.get(threadId) ?? 1,
      });
    });
    sdk.stub('threads.spawn', async (args: never) => {
      const data = args as {
        providerId: string;
        input: Array<{ text: string }>;
        environment: unknown;
      };
      assert.deepEqual(data.environment, { type: 'reuse', environmentId: 'env' });
      const id = 'advisor-' + data.providerId;
      prompts.push(data.input[0]!.text);
      tokens.set(id, tokenFrom(data.input[0]!.text));
      passes.set(id, 1);
      return makeThreadResponse({
        id,
        projectId: 'project',
        environmentId: 'env',
        providerId: data.providerId,
      });
    });
    sdk.stub('threads.send', async (args: never) => {
      const { threadId, input, mode } = args as {
        threadId: string;
        input: Array<{ text: string }>;
        mode: string;
      };
      assert.equal(mode, 'queue-if-active');
      tokens.set(threadId, tokenFrom(input[0]!.text));
      passes.set(threadId, 2);
      return { ok: true, delivery: 'sent' };
    });
    sdk.stub('threads.output', async (args: never) => {
      const { threadId } = args as { threadId: string };
      return {
        output: JSON.stringify({
          token: tokens.get(threadId),
          analysis:
            passes.get(threadId) === 1
              ? profileAnalysis
              : {
                  responses: [
                    {
                      claimId: 'c',
                      disposition: 'refine',
                      reason: 'proof resolved',
                      sources: ['source.ts:1'],
                    },
                  ],
                  recommendationChanged: { changed: false, reason: 'same' },
                  outOfScopeFindings: [],
                },
        }),
      };
    });
    await plugin(host.bb);
    const { startFakeCommittedService } = await import('./committed-service');
    await startFakeCommittedService(host);
    const tool = host.harness.behavior.callAgentTool;
    if (boot === 1) {
      const prep = JSON.parse(
        (await tool(
          'postbox_consultation_prepare',
          {
            key: 'ordinary',
            repoPath: directory,
            mode: 'council',
            question: 'exact question',
            scope: 'private fixture',
            options: [],
            ruleOuts: [],
            sources: [{ path: 'source.ts', identity: 'fixture-pinned' }],
          },
          context,
        )) as string,
      ) as { id: string; execution: { supported: boolean } };
      assert.equal(prep.execution.supported, true);
      const start = parse(await tool('postbox_consultation_start', { id: prep.id }, context));
      assert.equal(start.mode, 'ordinary');
      assert.equal(start.isolation, 'not-enforced');
      assert.equal(start.roster.length, 2);
      assert.equal(sdk.callsTo('threads.spawn').length, 2);
      assert.equal(sdk.callsTo('threads.fork').length, 0);
      const normalize = (prompt: string) =>
        prompt.replace(/Copy this token: [^\n]+/, 'Copy this token: <seat>');
      assert.equal(normalize(prompts[0]!), normalize(prompts[1]!));
      let view = parse(await tool('postbox_consultation_progress', { id: start.id }, context));
      assert.equal(view.status, 'awaiting_mediator');
      const challenge = {
        id: view.id,
        key: 'challenge',
        expectedRevision: view.revision,
        reason: 'material dispute',
        sources: ['source.ts:1'],
        claims: [
          {
            claimId: 'c',
            claim: 'Evidence conflict',
            conflictingSources: ['source.ts:1'],
            missingProof: '',
            highImpactRisk: '',
          },
        ],
      };
      view = parse(await tool('postbox_consultation_challenge', challenge, context));
      assert.equal(view.pass, 2);
      assert.equal(sdk.callsTo('threads.send').length, 2);
      await tool('postbox_consultation_challenge', challenge, context);
      assert.equal(sdk.callsTo('threads.send').length, 2);
      view = parse(await tool('postbox_consultation_progress', { id: view.id }, context));
      assert.equal(view.status, 'awaiting_mediator');
      assert.equal(view.history.length, 1);
      assert.equal(view.roster[0]!.model, null);
      assert.equal(view.roster[0]!.reportedSettings?.source, 'sdk.thread-default-settings');
      retained = parse(
        await tool(
          'postbox_consultation_finish',
          {
            id: view.id,
            key: 'finish',
            expectedRevision: view.revision,
            synthesis: {
              scope: 'fixture',
              question: 'exact question',
              recommendation: 'keep bounded work',
              rationale: 'fixture only',
              acceptedClaims: [
                { claimId: 'c', reason: 'proof resolved', sources: ['source.ts:1'] },
              ],
              rejectedClaims: [],
              ownerDecisions: [],
              confidence: { level: 'high', reason: 'fixture' },
              changeMyMind: [],
              suppliedRoster: [],
            },
          },
          context,
        ),
      );
      assert.equal(retained.status, 'completed');
    } else {
      assert.ok(retained);
      const recovered = parse(
        await tool('postbox_consultation_progress', { id: retained.id }, context),
      );
      assert.deepEqual(recovered, retained);
      assert.equal(sdk.callsTo('threads.spawn').length, 0);
      assert.equal(sdk.callsTo('threads.send').length, 0);
    }
    assert.deepEqual(readFileSync(source), sourceBytes);
    const inspection = new SqliteStore(dbPath);
    try {
      assert.equal(inspection.listActors('default').length, 0);
      assert.equal(inspection.listCrewRuns('default').length, 0);
    } finally {
      inspection.close();
    }
    await host.harness.lifecycle.dispose();
    host = undefined;
  }
  console.log(
    'ordinary bundled SDK132 fake-host pass1/pass2/replay/finish/reopen: PASS; no real provider acceptance',
  );
} finally {
  await host?.harness.lifecycle.dispose();
  if (oldDb === undefined) delete process.env.POSTBOX_DB;
  else process.env.POSTBOX_DB = oldDb;
  if (oldSpawner === undefined) delete process.env.POSTBOX_SPAWNER;
  else process.env.POSTBOX_SPAWNER = oldSpawner;
  rmSync(directory, { recursive: true, force: true });
}
