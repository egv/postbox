import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import plugin from '../server';

const boot = vi.hoisted(() => vi.fn());
vi.mock('../vendor/engine.mjs', () => ({ startEmbeddedEngine: boot }));
const runId = 'A'.repeat(26);
const projectId = 'proj_fixture';
const threadId = 'thr_fixture';
const failureId = 'B'.repeat(26);
const grant = `${threadId}/${runId}/work/${failureId}`;
const args = ['resolve-decision', runId, 'work', failureId, 'approved scope'];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.clearAllMocks(); });

async function fixture() {
  const get = vi.fn(async () => makeThreadResponse({ id: threadId, projectId }));
  const host = createFakePluginHost({ pluginId: 'postbox', settings: { workerDecisionApproval: grant, reviewReopenApproval: `${threadId}/${runId}/work/4` }, sdk: { threads: { get } } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const approve = vi.fn().mockReturnValueOnce('recorded').mockReturnValue('alreadyConsumed');
  const activate = vi.fn();
  boot.mockResolvedValue({ baseUrl: 'http://127.0.0.1:1', activate, dispose: async () => {},
    continueApproval: approve, setGlobalMemberLimit: async () => {} });
  await plugin(host.bb);
  const service = host.harness.behavior.runService('engine');
  await expect.poll(() => activate.mock.calls.length).toBe(1);
  return { ...host, approve, get, service };
}

it('attests exact CLI thread/project, passes trimmed scope and returns bounded disposition', async () => {
  const { harness, approve, get } = await fixture();
  const result = await harness.behavior.runCli(args, { projectId, threadId });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('recorded');
  expect(get).toHaveBeenCalledTimes(1);
  expect(approve).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledWith({ projectId, threadId, runId, taskKey: 'work', attempt: 0, failureId, reason: 'approved scope' });
  const replay = await harness.behavior.runCli(args, { projectId, threadId });
  expect(replay.stdout).toContain('already consumed');
});

it.each(['resolve-decision','reopen-review'] as const)('%s reports pre-admission revocation before invoking approval', async (command) => {
  const { harness, approve, get, service } = await fixture();
  const argv = command === 'resolve-decision' ? args : [command,runId,'work','4','approved scope'];
  let finish!: () => void;
  get.mockImplementation(() => new Promise(resolve => { finish = () => resolve(makeThreadResponse({ id: threadId, projectId })); }));
  const pending = harness.behavior.runCli(argv, { projectId, threadId });
  await expect.poll(() => get.mock.calls.length).toBe(1);
  service.controller.abort();
  await service.done;
  finish();
  expect(await pending).toMatchObject({exitCode:1,stderr:expect.stringMatching(/^ENGINE_NOT_READY:/)});
  expect(approve).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledOnce();
});

it('keeps disposition guidance on an invoked approval that throws while the epoch ends', async () => {
  const { harness, approve, service } = await fixture();
  approve.mockReset().mockImplementationOnce(() => {
    service.controller.abort();
    throw new Error('synthetic lost disposition');
  });
  const result = await harness.behavior.runCli(args, { projectId, threadId });
  await service.done;
  expect(result).toMatchObject({exitCode:1,stderr:expect.stringContaining('Inspect the exact grant, run activity and task state')});
  expect(result.stderr).not.toContain('ENGINE_NOT_READY');
  expect(approve).toHaveBeenCalledOnce();
});

it('does not commit when an exact grant was superseded during bounded SDK readback', async () => {
  const { harness, approve, get } = await fixture();
  let finish!: () => void;
  get.mockImplementation(() => new Promise(resolve => { finish = () => resolve(makeThreadResponse({ id: threadId, projectId })); }));
  const pending = harness.behavior.runCli(args, { projectId, threadId });
  await expect.poll(() => get.mock.calls.length).toBe(1);
  await harness.behavior.setSettings({ workerDecisionApproval: '' });
  finish();
  expect((await pending).exitCode).toBe(1);
  expect(approve).not.toHaveBeenCalled();
});
