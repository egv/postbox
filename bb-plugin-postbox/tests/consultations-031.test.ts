import { fieldsOf, rowToPatch } from '../lib/project-role-patch';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import plugin from '../server';
import { startFakeCommittedService } from './committed-service';
import { buildProjectFileConfig } from '../lib/project-file-config';
import { makeHarness, type TestHarness } from '../../tests/helpers';
import { config } from '../../tests/consultations/inputs';
let dir: string;
let engine: TestHarness;
let host: ReturnType<typeof createFakePluginHost>;
let address: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'postbox-031-native-'));
  engine = await makeHarness();
  address = await engine.app.listen({ host: '127.0.0.1', port: 0 });
  writeFileSync(join(dir, 'source.ts'), 'protected fixture source');
  host = createFakePluginHost({
    pluginId: 'postbox',
    dataDir: join(dir, 'host'),
    settings: { engineBaseUrl: address, organizeCrewThreads: false, hideCrewThreads: false },
  });
  await plugin(host.bb);
  await startFakeCommittedService(host);
});
afterEach(async () => {
  await host?.harness.lifecycle.dispose();
  await engine?.app.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
function body() {
  return {
    key: 'native',
    repoPath: dir,
    mode: 'advisor',
    question: 'Inspect boundary',
    scope: 'Pinned sources',
    options: [],
    ruleOuts: [],
    sources: [{ path: 'src/crew.ts', identity: 'base:PR14' }],
  };
}
function result(value: unknown): Record<string, unknown> {
  expect(typeof value).toBe('string');
  return JSON.parse(value as string) as Record<string, unknown>;
}
it('actual native operator/coordinator surface owns packets by calling thread and never starts an advisor', async () => {
  expect(host.harness.registrations.agentTools.map((x) => x.name)).toContain(
    'postbox_consultation_prepare',
  );
  const bytes = readFileSync(join(dir, 'source.ts')); // Sentinel: preparations use engine store, never source.
  const prepared = result(
    await host.harness.behavior.callAgentTool('postbox_consultation_prepare', body(), {
      threadId: 'thr_operator',
      projectId: 'p',
    }),
  );
  expect(prepared).toMatchObject({ state: 'prepared', execution: { supported: false } });
  const id = prepared.id as string;
  const denied = await host.harness.behavior.callAgentTool(
    'postbox_consultation_get',
    { id },
    { threadId: 'thr_coordinator', projectId: 'p' },
  );
  expect(denied).toMatchObject({ isError: true });
  const own = result(
    await host.harness.behavior.callAgentTool(
      'postbox_consultation_prepare',
      { ...body(), key: 'coordinator' },
      { threadId: 'thr_coordinator', projectId: 'p' },
    ),
  );
  expect(own.id).not.toBe(id);
  const start = () =>
    host.harness.behavior.callAgentTool(
      'postbox_consultation_start',
      { id },
      { threadId: 'thr_operator', projectId: 'p' },
    );
  expect(await start()).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('CONSULTATION_UNSUPPORTED') }],
  });
  await host.harness.behavior.callAgentTool(
    'postbox_consultation_cancel',
    { id, key: 'cancel', expectedVersion: 1, reason: 'Preserve evidence' },
    { threadId: 'thr_operator', projectId: 'p' },
  );
  expect(await start()).toMatchObject({ isError: true });
  expect(host.harness.inspection.sdk.callsTo('threads.spawn')).toEqual([]);
  expect(host.harness.inspection.sdk.callsTo('threads.send')).toEqual([]);
  expect(engine.services.store.listCrewRuns('default')).toEqual([]);
  expect(engine.services.store.listActors('default')).toEqual([]);
  expect(readFileSync(join(dir, 'source.ts'))).toEqual(bytes);
});
it('actual CLI returns durable ID, rejects forwarded-only identity and enforces exact grammar', async () => {
  const args = ['consultation', 'prepare', JSON.stringify(body()), '--actor', 'cli-owner'];
  const response = await host.harness.behavior.runCli(args, {
    threadId: 'thr_unattested',
    projectId: 'p',
  });
  expect(response.exitCode, JSON.stringify(response)).toBe(0);
  expect(response.stdout).toContain('"id"');
  const prepared = JSON.parse(response.stdout!) as { id: string };
  const get = await host.harness.behavior.runCli([
    'consultation',
    'get',
    JSON.stringify({ id: prepared.id }),
    '--actor',
    'cli-owner',
  ]);
  expect(get.exitCode).toBe(0);
  const absent = await host.harness.behavior.runCli(args.slice(0, 3), {
    threadId: 'thr_unattested',
    projectId: 'p',
  });
  expect(absent.exitCode).toBe(1);
  expect(absent.stderr).toContain('actor');
  for (const bad of [
    ['consultation', 'unknown', '{}', '--actor', 'x'],
    ['consultation', 'prepare', '{', '--actor', 'x'],
    [...args, '--extra'],
  ])
    expect((await host.harness.behavior.runCli(bad)).exitCode).toBe(1);
  const refusal = await host.harness.behavior.runCli([
    'consultation',
    'start',
    JSON.stringify({ id: prepared.id }),
    '--actor',
    'cli-owner',
  ]);
  expect(refusal.exitCode).toBe(1);
  expect(refusal.stderr).toContain('CONSULTATION_UNSUPPORTED');
});
it('actual panel payload builder and strict SDK RPC preserve consultation profiles on cap-only save', async () => {
  engine.services.projectConfig.write(dir, { maxParallelWorkers: 2, consultations: config });
  const original = engine.services.projectConfig.read(dir);
  const payload = buildProjectFileConfig(original, 3, {});
  const reply = await host.harness.behavior.callRpc('setProjectConfig', {
    repoPath: dir,
    config: payload,
  });
  expect(reply).toMatchObject({ ok: true });
  expect(engine.services.projectConfig.read(dir)).toEqual({
    maxParallelWorkers: 3,
    consultations: config,
  });
  const bad = { ...payload, consultations: { ...config, capability: 'invented' } };
  await expect(
    host.harness.behavior.callRpc('setProjectConfig', { repoPath: dir, config: bad }),
  ).rejects.toThrow();
});
it('native shared bearer is refused before HTTP forwarding', async () => {
  await host.harness.lifecycle.dispose();
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const tokenHost = createFakePluginHost({
    pluginId: 'postbox',
    dataDir: join(dir, 'token-host'),
    settings: {
      engineBaseUrl: address,
      engineToken: 'shared',
      organizeCrewThreads: false,
      hideCrewThreads: false,
    },
  });
  host = tokenHost;
  await plugin(host.bb);
  await startFakeCommittedService(host);
  const before = fetchSpy.mock.calls.length;
  expect(
    await host.harness.behavior.callAgentTool('postbox_consultation_prepare', body(), {
      threadId: 'thr',
      projectId: 'p',
    }),
  ).toMatchObject({ isError: true });
  expect(fetchSpy.mock.calls.length).toBe(before);
});

it('incompatible external successes are errors and native external start refuses locally', async () => {
  const prepared = result(
    await host.harness.behavior.callAgentTool('postbox_consultation_prepare', body(), {
      threadId: 'thr_operator',
      projectId: 'p',
    }),
  );
  const mocked = vi.spyOn(globalThis, 'fetch');
  for (const value of [{}, { ...prepared, version: 99 }, prepared]) {
    mocked.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(value), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const operation = value === prepared ? 'start' : 'get';
    const response = await host.harness.behavior.runCli([
      'consultation',
      operation,
      JSON.stringify({ id: prepared.id }),
      '--actor',
      'owner',
    ]);
    expect(response.exitCode, JSON.stringify(response)).toBe(1);
    expect(JSON.parse(response.stderr!).code).toBe('INTERNAL');
    expect(
      await host.harness.behavior.callAgentTool(
        'postbox_consultation_' + operation,
        { id: prepared.id },
        { threadId: 'thr_operator', projectId: 'p' },
      ),
    ).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining(operation === 'start' ? '"code":"CONSULTATION_UNSUPPORTED"' : '"code":"INTERNAL"') }],
    });
  }
});

it('fresh compatible engine reply is accepted by both CLI and native get', async () => {
  const prepared = result(
    await host.harness.behavior.callAgentTool('postbox_consultation_prepare', body(), {
      threadId: 'thr_operator',
      projectId: 'p',
    }),
  );
  vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
    Promise.resolve(new Response(JSON.stringify(prepared), { status: 200 })),
  );
  expect(
    (
      await host.harness.behavior.runCli([
        'consultation',
        'get',
        JSON.stringify({ id: prepared.id }),
        '--actor',
        'owner',
      ])
    ).exitCode,
  ).toBe(0);
  expect(
    result(
      await host.harness.behavior.callAgentTool(
        'postbox_consultation_get',
        { id: prepared.id },
        { threadId: 'thr_operator', projectId: 'p' },
      ),
    ),
  ).toEqual(prepared);
});
it('stale actual panel/RPC save preserves profiles edited after the panel opened', async () => {
  engine.services.projectConfig.write(dir, { maxParallelWorkers: 2, consultations: config });
  const stale = engine.services.projectConfig.read(dir);
  const edited = {
    ...config,
    advisors: {
      ...config.advisors,
      a: { ...config.advisors.a, prompt: 'Newer user edit' },
      added: { ...config.advisors.b, label: 'New advisor' },
    },
  };
  engine.services.projectConfig.write(dir, { maxParallelWorkers: 2, consultations: edited });
  const payload = buildProjectFileConfig(stale, 7, {});
  expect(
    await host.harness.behavior.callRpc('setProjectConfig', { repoPath: dir, config: payload }),
  ).toMatchObject({ ok: true });
  expect(engine.services.projectConfig.read(dir)).toEqual({
    maxParallelWorkers: 7,
    consultations: edited,
  });
});
it('legacy external engine refusal never falls back to its destructive replacement PUT', async () => {
  engine.services.projectConfig.write(dir, { maxParallelWorkers: 2, consultations: config });
  const original = readFileSync(join(dir, '.postbox', 'crew.yaml'));
  let replacementWrites = 0;
  const nativeFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    if (url.endsWith('/crew/projects/config/preserve'))
      return Promise.resolve(
        new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Legacy route absent' }), {
          status: 404,
        }),
      );
    if (url.endsWith('/crew/projects/config') && init?.method === 'PUT') replacementWrites++;
    return nativeFetch(input, init);
  });
  const reply = await host.harness.behavior.callRpc('setProjectConfig', {
    repoPath: dir,
    config: buildProjectFileConfig({}, 5, {}),
  });
  expect(reply).toMatchObject({ ok: false });
  expect(replacementWrites).toBe(0);
  expect(readFileSync(join(dir, '.postbox', 'crew.yaml'))).toEqual(original);
});

for (const matchingGlobalPin of [false, true])
  it(
    'cap-only actual panel/RPC preserves explicit worker pins, including matching global values ' +
      matchingGlobalPin,
    async () => {
      const pins = { provider: 'codex', reasoningLevel: 'high', label: 'Pinned worker' };
      let baseline = engine.services.crewRoles.list('default').find((x) => x.key === 'worker')!;
      if (matchingGlobalPin)
        baseline = engine.services.crewRoles.upsert('default', {
          ...baseline,
          provider: pins.provider,
          reasoningLevel: pins.reasoningLevel,
        });
      engine.services.projectConfig.write(dir, {
        maxParallelWorkers: 2,
        roles: { worker: pins },
        consultations: config,
      });
      const original = engine.services.projectConfig.read(dir);
      const effective = { ...baseline, ...pins };
      const patch = rowToPatch(
        { key: 'worker', kind: 'worker', global: baseline, fields: fieldsOf(effective) },
        original.roles?.worker,
      );
      const payload = buildProjectFileConfig(original, 4, patch ? { worker: patch } : {});
      expect(
        await host.harness.behavior.callRpc('setProjectConfig', { repoPath: dir, config: payload }),
      ).toMatchObject({ ok: true });
      expect(engine.services.projectConfig.read(dir)).toEqual({
        maxParallelWorkers: 4,
        roles: { worker: pins },
        consultations: config,
      });
    },
  );
it('projects global and inherited roles from one read so a racing global change does not become a local pin', async()=>{
  const roleService=engine.services.crewRoles;
  const get=roleService.list.bind(roleService);
  const worker=get('default').find(role=>role.key==='worker')!;
  roleService.upsert('default',{...worker,model:'private/model-a'});
  engine.services.projectConfig.write(dir,{maxParallelWorkers:2,consultations:config});
  let reads=0;
  const race=vi.spyOn(roleService,'list').mockImplementation(tenant=>{
    const snapshot=get(tenant);
    // Simulate a global change immediately after the first lookup returns a snapshot.
    if (++reads===1) roleService.upsert(tenant,{...worker,model:'private/model-b'});
    return snapshot;
  });
  const result=await host.harness.behavior.callRpc('getProjectConfig',{repoPath:dir,withRoleBaseline:true}) as import('../server').EngineResult<import('../server').ProjectConfigView>;
  race.mockRestore();
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  const view=result.data;
  const effective=view.roles.find(role=>role.key==='worker')!;
  const baseline=view.globalRoles?.find(role=>role.key==='worker');
  const patch=rowToPatch({key:'worker',kind:'worker',global:baseline,fields:fieldsOf(effective)},view.config.roles?.worker);
  const payload=buildProjectFileConfig(view.config,4,patch?{worker:patch}:{});
  expect(await host.harness.behavior.callRpc('setProjectConfig',{repoPath:dir,config:payload})).toMatchObject({ok:true});
  expect(engine.services.projectConfig.read(dir)).toEqual({maxParallelWorkers:4,consultations:config});
  expect(reads).toBe(1);
  expect(baseline?.model).toBe(effective.model);
  roleService.upsert('default',{...worker,model:'private/model-c'});
  const plain=await host.harness.behavior.callRpc('getProjectConfig',{repoPath:dir});
  expect(plain).toMatchObject({ok:true,data:{roles:expect.arrayContaining([expect.objectContaining({key:'worker',model:'private/model-c'})])}});
  expect(plain).not.toHaveProperty('data.globalRoles');
});

it('accepts a verified legacy external editor baseline and rejects a legacy mixed snapshot', async () => {
  const realFetch=globalThis.fetch;
  const wire=vi.spyOn(globalThis,'fetch').mockImplementation((input,init)=>{
    const url=new URL(String(input));
    url.searchParams.delete('withRoleBaseline'); // older engine ignores the opt-in flag
    return realFetch(url,init);
  });
  const roleService=engine.services.crewRoles;
  const get=roleService.list.bind(roleService);
  const worker=get('default').find(role=>role.key==='worker')!;
  roleService.upsert('default',{...worker,model:'private/legacy',provider:'codex',reasoningLevel:'high'});
  engine.services.projectConfig.write(dir,{maxParallelWorkers:2,roles:{worker:{provider:'',reasoningLevel:''}},consultations:config});
  const input={repoPath:dir,withRoleBaseline:true};
  expect(await host.harness.behavior.callRpc('getProjectConfig',input)).toMatchObject({ok:true,data:{globalRoles:expect.arrayContaining([expect.objectContaining({key:'worker',model:'private/legacy'})])}});
  expect(wire.mock.calls).toHaveLength(2);
  const race=vi.spyOn(roleService,'list').mockImplementationOnce(tenant=>{
    const snapshot=get(tenant);
    roleService.upsert(tenant,{...worker,model:'private/updated'});
    return snapshot;
  });
  expect(await host.harness.behavior.callRpc('getProjectConfig',input)).toMatchObject({ok:false,error:{code:'engineError',message:expect.stringContaining('consistent project role baseline')}});
  race.mockRestore();
  expect(await host.harness.behavior.callRpc('getProjectConfig',input)).toMatchObject({ok:true,data:{globalRoles:expect.arrayContaining([expect.objectContaining({key:'worker',model:'private/updated'})])}});
  expect(engine.services.projectConfig.read(dir).maxParallelWorkers).toBe(2);
});

for (const globallyPinned of [true, false])
  it(
    'cap-only panel/RPC retains explicit pin clears and rejects later global inheritance ' +
      globallyPinned,
    async () => {
      const baseline = engine.services.crewRoles.list('default').find((x) => x.key === 'worker')!;
      if (globallyPinned)
        engine.services.crewRoles.upsert('default', {
          ...baseline,
          provider: 'codex',
          reasoningLevel: 'high',
        });
      const pinnedGlobal = engine.services.crewRoles
        .list('default')
        .find((x) => x.key === 'worker')!;
      engine.services.projectConfig.write(dir, {
        maxParallelWorkers: 2,
        roles: { worker: { label: 'Clear inherited pins' } },
        consultations: config,
      });
      const file = join(dir, '.postbox', 'crew.yaml');
      writeFileSync(
        file,
        readFileSync(file, 'utf8').replace(
          '    label: Clear inherited pins',
          '    label: Clear inherited pins' +
            String.fromCharCode(10) +
            '    provider: ""' +
            String.fromCharCode(10) +
            '    reasoningLevel: ""',
        ),
      );
      const read = (await host.harness.behavior.callRpc('getProjectConfig', { repoPath: dir })) as {
        ok: true;
        data: { config: import('../server').CrewFileConfig; roles: import('../server').RoleDef[] };
      };
      const worker = read.data.roles.find((x) => x.key === 'worker')!;
      const patch = rowToPatch(
        { key: 'worker', kind: 'worker', global: pinnedGlobal, fields: fieldsOf(worker) },
        read.data.config.roles?.worker,
      );
      expect(
        await host.harness.behavior.callRpc('setProjectConfig', {
          repoPath: dir,
          config: buildProjectFileConfig(read.data.config, 3, patch ? { worker: patch } : {}),
        }),
      ).toMatchObject({ ok: true });
      engine.services.crewRoles.upsert('default', {
        ...baseline,
        provider: 'codex',
        reasoningLevel: 'high',
      });
      const after = (await host.harness.behavior.callRpc('getProjectConfig', {
        repoPath: dir,
      })) as typeof read;
      const effective = after.data.roles.find((x) => x.key === 'worker')!;
      expect(effective.provider).toBeUndefined();
      expect(effective.reasoningLevel).toBeUndefined();
      expect(
        Object.hasOwn(engine.services.projectConfig.read(dir).roles!.worker!, 'provider'),
      ).toBe(true);
    },
  );
