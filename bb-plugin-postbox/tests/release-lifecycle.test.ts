import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import plugin from '../server';
import * as organizer from '../crew-organizer';

const engine = vi.hoisted(() => ({
  start: vi.fn(),
  dispose: vi.fn(async () => undefined),
  prepare: vi.fn(),
  readLimit: vi.fn(),
  setLimit: vi.fn(async (_value: number) => undefined),
}));
vi.mock('../vendor/engine.mjs', () => ({ startEmbeddedEngine: engine.start }));
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); vi.clearAllMocks(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-release-lifecycle-'));
  const host = createFakePluginHost({ pluginId: 'postbox', dataDir: dir, settings: {
    organizeCrewThreads: false, hideCrewThreads: false, globalMemberLimit: 40,
  } });
  cleanup.push(async () => { try { await host.harness.lifecycle.dispose(); } finally { rmSync(dir, { recursive: true, force: true }); } });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]'));
  engine.start.mockResolvedValue({ baseUrl: 'http://127.0.0.1:1', dispose: engine.dispose,
    activate: engine.prepare, getGlobalMemberLimit: engine.readLimit, setGlobalMemberLimit: engine.setLimit,
    onActivity: () => () => undefined,
    identity: { engineBuildId: 'fixture-engine', dataPath: join(dir, 'postbox.db') },
  });
  engine.readLimit.mockReturnValue(40);
  return { ...host, fetch };
}

it('factory does not boot; a committed service owns the startup cap, bridge, and teardown', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  expect(engine.start).not.toHaveBeenCalled();
  expect(await harness.behavior.callRpc('listRuns', null)).toMatchObject({ ok: false, error: { code: 'engineNotReady' } });
  expect(fetch).not.toHaveBeenCalled();
  const service = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls).toEqual([[40]]);
  expect(engine.start).toHaveBeenCalledWith(expect.any(String), expect.any(Function), undefined,
    expect.objectContaining({ memberLimit: 40 }));
  expect(await harness.behavior.callRpc('getGlobalMemberLimit', null)).toEqual({ ok: true, data: { limit: 40 } });
  expect(await harness.behavior.callRpc('listRuns', null)).toEqual({ ok: true, data: [] });
  await harness.behavior.setSettings({ globalMemberLimit: 32 });
  await expect.poll(() => engine.setLimit.mock.calls).toEqual([[32]]);
  service.controller.abort();
  await service.done;
  expect(engine.dispose).toHaveBeenCalledOnce();
  await harness.behavior.setSettings({ globalMemberLimit: 41 });
  expect(engine.setLimit).toHaveBeenCalledOnce();
  expect(await harness.behavior.callRpc('listRuns', null)).toMatchObject({ ok: false, error: { code: 'engineNotReady' } });
});

it('reports a stable CLI startup code before and between epochs, distinct from ready external mode', async () => {
  const { bb, harness, fetch } = fixture();
  const context = { projectId: 'proj_fixture',threadId:'thr_operator' };
  const consult = ['consultation','get','{"id":"fixture"}','--actor','fixture'];
  const grants = [['resolve-decision','run','task','failure','reason'],['reopen-review','run','task','1','reason']];
  const crew = ['crew','fixture','--repo','/tmp'];
  await plugin(bb);
  const assertUnready = async () => {
    const result = await harness.behavior.runCli(consult, context);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr!)).toMatchObject({code:'ENGINE_NOT_READY'});
    for (const args of [...grants,crew]) {
      const failure = await harness.behavior.runCli(args, context);
      expect(failure.exitCode).toBe(1);
      expect(failure.stderr).toMatch(/^ENGINE_NOT_READY:/);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(harness.inspection.sdk.callsTo('threads.get')).toHaveLength(0);
  };
  await assertUnready();
  const epoch = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  epoch.controller.abort(); await epoch.done;
  await assertUnready();
  await harness.behavior.setSettings({ engineBaseUrl: 'http://127.0.0.1:9' });
  const external = harness.behavior.runService('engine');
  try {
    await expect.poll(async () => await harness.behavior.callRpc('getGlobalMemberLimit',null)).toMatchObject({ok:false,error:{message:'Requires the embedded engine'}});
    for (const args of grants) {
      const failure = await harness.behavior.runCli(args, context);
      expect(failure.exitCode).toBe(1);
      expect(failure.stderr).toMatch(/requires|is required/i);
      expect(failure.stderr).not.toContain('ENGINE_NOT_READY');
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally { external.controller.abort(); await external.done; }
});

it('returns strict bounded worker identity and a different epoch on a committed restart', async () => {
  const { bb, harness } = fixture();
  const nonce = 'Fixture_nonce_1234';
  await plugin(bb);
  expect(await harness.behavior.callRpc('getRuntimeIdentity', { nonce })).toMatchObject({ ok: false, error: { code: 'ENGINE_NOT_READY' } });
  await expect(harness.behavior.callRpc('getRuntimeIdentity', { nonce, extra: true })).rejects.toThrow();
  const first = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  const a = await harness.behavior.callRpc('getRuntimeIdentity', { nonce });
  expect(a).toMatchObject({ ok: true, data: { nonce, engineBuildId: 'fixture-engine', pluginVersion: '0.2.0', nodeAbi: process.versions.modules, readiness: 'ready' } });
  first.controller.abort();
  await first.done;
  const second = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(2);
  const b = await harness.behavior.callRpc('getRuntimeIdentity', { nonce: `${nonce}x` });
  expect(b).toMatchObject({ ok: true, data: { nonce: `${nonce}x` } });
  expect(b).not.toMatchObject({ data: { serviceEpoch: (a as { data: { serviceEpoch: string } }).data.serviceEpoch } });
  second.controller.abort();
  await second.done;
});

it('uses one epoch for the complete project baseline and discards a mixed old read on restart', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const input = { repoPath: '/private-fixture', withRoleBaseline: true };
  const roles = [{ key: 'worker', model: 'inherited' }];
  const plain = { repoPath: input.repoPath, config: { maxParallelWorkers: 2 }, roles };
  const snapshot = { ...plain, globalRoles: roles };
  const first = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  let release!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const stale = harness.behavior.callRpc('getProjectConfig', input);
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  expect(fetch.mock.calls[0]?.[0]).toEqual(expect.stringContaining('&withRoleBaseline=1'));
  first.controller.abort();
  await first.done;
  const second = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(2);
  try {
    release(Response.json(snapshot));
    expect(await stale).toMatchObject({ ok: false, error: { code: 'engineNotReady' } });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(Response.json(snapshot));
    expect(await harness.behavior.callRpc('getProjectConfig', input)).toEqual({ ok: true, data: snapshot });
    expect(fetch.mock.calls[1]?.[1]?.signal).not.toBe(fetch.mock.calls[0]?.[1]?.signal);
    fetch.mockResolvedValueOnce(Response.json(plain));
    expect(await harness.behavior.callRpc('getProjectConfig', input)).toMatchObject({ ok: false, error: { code: 'engineError' } });
    fetch.mockResolvedValueOnce(Response.json(plain));
    expect(await harness.behavior.callRpc('getProjectConfig', { repoPath: input.repoPath })).toEqual({ ok: true, data: plain });
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally { second.controller.abort(); await second.done; }
});

it('rechecks the editor epoch after body decode and before returning the RPC result', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const first = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  let decode!: (data: unknown) => void;
  const body = new Promise(resolve => { decode = resolve; });
  const json = vi.fn(() => body);
  const headers = new Response(null, { status: 200 });
  Object.defineProperty(headers, 'json', { value: json });
  fetch.mockResolvedValueOnce(headers);
  const result = harness.behavior.callRpc('getProjectConfig', { repoPath: '/private-fixture', withRoleBaseline: true });
  await expect.poll(() => json.mock.calls.length).toBe(1);
  decode({ repoPath: '/private-fixture', config: {}, roles: [], globalRoles: [] });
  // Decode resumes the bridge first, then revocation runs before the RPC resumes.
  queueMicrotask(() => first.controller.abort());
  expect(await result).toMatchObject({ ok: false, error: { code: 'engineNotReady' } });
  await first.done;
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['panel', 'cli', 'native'] as const)('treats %s Start as uncertain when revocation follows the last HTTP guard', async (surface) => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const epoch = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  let decode!: (data: unknown) => void;
  const body = new Promise(resolve => { decode = resolve; });
  const json = vi.fn(() => body);
  const response = new Response(null, { status: 201 });
  Object.defineProperty(response, 'json', { value: json });
  fetch.mockResolvedValueOnce(response);
  const result = surface === 'panel'
    ? harness.behavior.callRpc('startCrewFromThread', {threadId:'thr_fixture', brief:'fixture'})
    : surface === 'cli'
      ? harness.behavior.runCli(['crew','fixture','--repo','/tmp'])
      : harness.behavior.callAgentTool('postbox_start_crew', {brief:'fixture',supervision:'off'},{threadId:'thr_fixture',projectId:'fixture'});
  await expect.poll(() => json.mock.calls.length).toBe(1);
  decode({id:'01K00000000000000000000000',state:'planning',createdAt:'2026-11-24T00:00:00.000Z'});
  // The native helper has one extra .catch promise before body continuation.
  const abort = () => epoch.controller.abort();
  queueMicrotask(surface === 'native' ? () => queueMicrotask(abort) : abort);
  const value = await result;
  await epoch.done;
  if (surface === 'panel') expect(value).toMatchObject({ok:false,error:{code:'engineResponseUncertain'}});
  else if (surface==='cli') expect(value).toMatchObject({exitCode:1});
  else expect(value).toMatchObject({isError:true});
  expect(JSON.stringify(value)).toMatch(/do not (automatically )?resend/i);
  expect(JSON.stringify(value)).not.toContain('ENGINE_NOT_READY');
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[1]?.method).toBe('POST');
});

it.each(['cli', 'native'] as const)('discards %s consultation results at the final response boundary', async (surface) => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const epoch = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  const body = {id:'01K00000000000000000000000',key:'cancel-fixture',expectedVersion:1,reason:'Private fixture'};
  let finish!: (chunk: {done:true}) => void;
  const end = new Promise<{done:true}>(resolve => { finish = resolve; });
  const reader = {read:vi.fn().mockResolvedValueOnce({done:false,value:new TextEncoder().encode('{"code":"CONFLICT","message":"old-epoch-marker"}')} ).mockReturnValue(end),releaseLock:vi.fn()};
  const response = new Response(null, { status: 409 });
  Object.defineProperty(response, 'body', { value: {getReader:()=>reader} });
  fetch.mockResolvedValueOnce(response);
  const result = surface === 'cli'
    ? harness.behavior.runCli(['consultation','cancel',JSON.stringify(body),'--actor','private-fixture'])
    : harness.behavior.callAgentTool('postbox_consultation_cancel', body,{threadId:'thr_fixture',projectId:'fixture'});
  await expect.poll(() => reader.read.mock.calls.length).toBe(2);
  finish({done:true});
  queueMicrotask(() => epoch.controller.abort());
  const value = await result;
  await epoch.done;
  expect(JSON.stringify(value)).toContain('Do not resend with a new key');
  expect(JSON.stringify(value)).not.toContain('old-epoch-marker');
  expect(fetch).toHaveBeenCalledOnce();
});

it('does not turn an invalid panel Start receipt into success', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const epoch = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  try {
    fetch.mockResolvedValueOnce(Response.json({}, {status:201}));
    expect(await harness.behavior.callRpc('startCrewFromThread', {threadId:'thr_fixture',brief:'fixture'}))
      .toMatchObject({ok:false,error:{code:'engineResponseUncertain',message:expect.stringMatching(/do not (automatically )?resend/i)}});
    expect(fetch).toHaveBeenCalledOnce();
  } finally {epoch.controller.abort(); await epoch.done;}
});

it('refuses native member dispatch if membership completes across revocation', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const epoch = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  let decode!: (data: unknown) => void;
  const body = new Promise(resolve => { decode = resolve; });
  const json = vi.fn(() => body);
  const response = new Response(null, {status:200});
  Object.defineProperty(response,'json',{value:json});
  fetch.mockResolvedValueOnce(response);
  const result = harness.behavior.callAgentTool('crew_claim_task', {}, {threadId:'thr_fixture',projectId:'fixture'});
  await expect.poll(() => json.mock.calls.length).toBe(1);
  decode({id:'member',crewRunId:'run'});
  queueMicrotask(() => queueMicrotask(() => epoch.controller.abort()));
  const value = await result;
  await epoch.done;
  expect(value).toMatchObject({isError:true});
  expect(JSON.stringify(value)).toContain('ENGINE_NOT_READY');
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[1]?.method).toBe('GET');
});

it('fences the organizer preview result after its final awaited read', async () => {
  const {bb,harness,fetch}=fixture();
  await plugin(bb);
  const epoch=harness.behavior.runService('engine');
  await expect.poll(()=>engine.prepare.mock.calls.length).toBe(1);
  let release!: (value: organizer.OrganizationResult)=>void;
  const pending=new Promise<organizer.OrganizationResult>(resolve=>{release=resolve;});
  const real=organizer.createCrewOrganizer;
  const preview=vi.fn(()=>pending);
  const organizerFactory=vi.spyOn(organizer,'createCrewOrganizer').mockImplementation((...args)=>({...real(...args),previewCleanup:preview}));
  const result=harness.behavior.callRpc('previewFinishedCrewThreads',null);
  await expect.poll(()=>preview.mock.calls.length).toBe(1);
  release({version:1,eligible:0,examined:0,updated:0,archived:0,skipped:0,errors:0,entries:[],omitted:0});
  queueMicrotask(()=>epoch.controller.abort());
  expect(await result).toMatchObject({ok:false,error:{code:'engineNotReady'}});
  await epoch.done;
  expect(organizerFactory).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it('labels organizer coverage revocation as not-ready and preserves a current SDK failure', async () => {
  const {bb,harness,fetch}=fixture();
  await plugin(bb);
  const epoch=harness.behavior.runService('engine');
  await expect.poll(()=>engine.prepare.mock.calls.length).toBe(1);
  let release!: (value:[])=>void;
  const pending=new Promise<[]>(resolve=>{release=resolve;});
  const list=vi.fn().mockRejectedValueOnce(new Error('private fixture failure')).mockReturnValueOnce(pending);
  harness.sdk.stub('threads.list',list);
  expect(await harness.behavior.callRpc('auditCrewThreadCoverage',null)).toMatchObject({ok:false,error:{code:'engineError'}});
  const result=harness.behavior.callRpc('auditCrewThreadCoverage',null);
  await expect.poll(()=>list.mock.calls.length).toBe(2);
  epoch.controller.abort();
  await epoch.done;
  release([]);
  expect(await result).toMatchObject({ok:false,error:{code:'engineNotReady'}});
  expect(list).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});

it('never labels an admitted CLI Start lost across disposal as retryable startup', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const service = harness.behavior.runService('engine');
  await expect.poll(()=>engine.prepare.mock.calls.length).toBe(1);
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(()=>new Promise(resolve=>{ finish=resolve; }));
  const start=harness.behavior.runCli(['crew','synthetic','--repo','/tmp']);
  await expect.poll(()=>fetch.mock.calls.length).toBe(1);
  service.controller.abort(); await service.done;
  finish(new Response('null',{status:201}));
  const result=await start;
  expect(result).toMatchObject({exitCode:1,stderr:expect.stringMatching(/do not (automatically )?resend/i)});
  expect(result.stderr).not.toContain('ENGINE_NOT_READY');
  expect(fetch).toHaveBeenCalledOnce();
});

it('marks a forwarded panel Start as uncertain, not retryable startup, on disposal', async () => {
  const {bb,harness,fetch}=fixture();
  await plugin(bb);
  const input={threadId:'thr_fixture',brief:'fixture'};
  expect(await harness.behavior.callRpc('startCrewFromThread',input)).toMatchObject({ok:false,error:{code:'engineNotReady'}});
  const service=harness.behavior.runService('engine');
  await expect.poll(()=>engine.prepare.mock.calls.length).toBe(1);
  let finish!: (response: Response)=>void;
  fetch.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const admitted=harness.behavior.callRpc('startCrewFromThread',input);
  await expect.poll(()=>fetch.mock.calls.length).toBe(1);
  service.controller.abort(); await service.done;
  finish(new Response('{}',{status:201}));
  expect(await admitted).toMatchObject({ok:false,error:{code:'engineResponseUncertain',message:expect.stringMatching(/do not (automatically )?resend/i)}});
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/crew/runs/from-thread'),expect.objectContaining({method:'POST'}));
});

it('discards a response that crosses disposal and never reroutes an admitted mutation', async () => {
  const { bb, harness, fetch } = fixture();
  await plugin(bb);
  const service = harness.behavior.runService('engine');
  await expect.poll(() => engine.prepare.mock.calls.length).toBe(1);
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = harness.behavior.callRpc('pauseRun', { runId: 'synthetic' });
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  service.controller.abort();
  await service.done;
  finish(new Response('null', { status: 202 }));
  const result = await old;
  expect(result).toMatchObject({ ok: false });
  expect(JSON.stringify(result)).toMatch(/uncertain|may have committed/i);
  expect(fetch).toHaveBeenCalledOnce();
});
