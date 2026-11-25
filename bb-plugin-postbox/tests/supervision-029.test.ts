import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, beforeEach, expect, it } from 'vitest';
import plugin from '../server';
import { registerCrewTools } from '../crew-tools';
import { makeHarness, type TestHarness } from '../../tests/helpers';
import { FakeThreadResolver } from '../../src/services/thread-resolver';

let directory: string;
let harness: TestHarness;
let host: ReturnType<typeof createFakePluginHost>;
let baseUrl: string;
const threadId = 'thr_owner';
const projectId = 'prj_owner';

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'postbox-029-native-'));
  harness = await makeHarness();
  harness.services.threadResolver = new FakeThreadResolver({ [threadId]: directory }, [], false, {
    [threadId]: projectId,
  });
  baseUrl = await harness.app.listen({ port: 0, host: '127.0.0.1' });
  host = createFakePluginHost({
    pluginId: 'postbox',
    dataDir: join(directory, 'host'),
    settings: { engineBaseUrl: baseUrl, organizeCrewThreads: false, hideCrewThreads: false },
  });
});
afterEach(async () => {
  await host?.harness.lifecycle.dispose();
  await harness?.app.close();
  rmSync(directory, { recursive: true, force: true });
});

it('native starter privately invokes the embedded issuer with pinned SDK context', async () => {
  const requests: Array<{ threadId: string; projectId: string }> = [];
  const cfg = {
    baseUrl,
    token: '',
    issueSupervisorProof: (ctx: { threadId: string; projectId: string }) => {
      requests.push(ctx);
      return 'invalid-private-proof';
    },
  };
  registerCrewTools(host.bb, cfg);
  const result = await host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    { brief: 'offline native' },
    { threadId, projectId },
  );
  expect(requests).toEqual([expect.objectContaining({ threadId, projectId })]);
  expect(result).toMatchObject({ isError: true });
  expect(harness.services.store.listCrewRuns('default')).toEqual([]);
});

it('CLI forwarded IDs cannot authorize required supervision', async () => {
  await plugin(host.bb);
  const { startFakeCommittedService } = await import('./committed-service');
  await startFakeCommittedService(host);
  const result = await host.harness.behavior.runCli(
    [
      'crew',
      'offline cli',
      '--repo',
      directory,
      '--project',
      projectId,
      '--supervision',
      'required',
    ],
    { threadId, projectId },
  );
  expect(result.exitCode, JSON.stringify(result)).toBe(1);
  expect(result.stderr).toContain('FORBIDDEN');
  expect(harness.services.store.listCrewRuns('default')).toEqual([]);
});
