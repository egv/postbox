import { afterEach, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { registerConsultationTools, runConsultationCli } from '../consultation-tools';
const execution = () => ({
  id: 'consult',
  revision: 1,
  status: 'running',
  mode: 'ordinary',
  isolation: 'not-enforced',
  projectId: 'project',
  environmentId: 'environment',
  pass: 1,
  maxPasses: 2,
  createdAt: '2026-11-24T00:00:00Z',
  deadlineAt: '2026-11-24T00:30:00Z',
  stopRequested: false,
  roster: [
    {
      key: 'a',
      profile: { provider: 'fake-a', model: 'model', reasoningLevel: 'high' },
      threadId: 'advisor',
      token: 'reply-token',
      status: 'running',
      providerId: null,
      model: null,
      reasoningLevel: null,
    },
  ],
  history: [],
  diagnostics: [],
  upstreamIdentityVerified: false,
});
const servers: Server[] = [];
const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((h) => h.harness.lifecycle.dispose()));
  await Promise.all(
    servers
      .splice(0)
      .map(
        (s) => new Promise<void>((resolve, reject) => s.close((e) => (e ? reject(e) : resolve()))),
      ),
  );
});
async function engine(reply: unknown) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push({ url: req.url!, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url?.endsWith('/get') ? { execution: { supported: true } } : reply));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { cfg: { baseUrl: `http://127.0.0.1:${addr.port}`, token: '' }, calls };
}
it('registers ordinary progress/challenge/finish/stop/reconcile on the actual native surface', () => {
  const host = createFakePluginHost({ pluginId: 'postbox' });
  hosts.push(host);
  registerConsultationTools(host.bb, { baseUrl: 'http://127.0.0.1:1', token: '' });
  expect(host.harness.registrations.agentTools.map((t) => t.name)).toEqual(
    expect.arrayContaining(
      ['progress', 'challenge', 'finish', 'stop', 'reconcile'].map(
        (op) => `postbox_consultation_${op}`,
      ),
    ),
  );
});
it('CLI accepts a schema-valid ordinary execution and rejects malformed success', async () => {
  const { cfg, calls } = await engine(execution());
  const result = await runConsultationCli(
    ['progress', '{"id":"consult"}', '--actor', 'owner'],
    cfg,
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({ mode: 'ordinary', isolation: 'not-enforced' });
  expect(calls[0]?.url).toBe('/v1/consultations/progress');
  const malformed = await engine({ ok: true });
  expect(
    (await runConsultationCli(['progress', '{"id":"consult"}', '--actor', 'owner'], malformed.cfg))
      .exitCode,
  ).toBe(1);
});
it('native binds start to calling project and exact environment, rejecting an override before start dispatch', async () => {
  const { cfg, calls } = await engine(execution());
  const host = createFakePluginHost({
    pluginId: 'postbox',
    sdk: {
      threads: {
        get: async () =>
          makeThreadResponse({ id: 'caller', projectId: 'project', environmentId: 'environment' }),
      },
    },
  });
  hosts.push(host);
  registerConsultationTools(host.bb, { ...cfg, ordinaryAvailable: true });
  const result = await host.harness.behavior.callAgentTool(
    'postbox_consultation_start',
    { id: 'consult' },
    { threadId: 'caller', projectId: 'project' },
  );
  expect(typeof result).toBe('string');
  expect(calls.find((c) => c.url.endsWith('/start'))?.body).toMatchObject({
    projectId: 'project',
    environmentId: 'environment',
  });
  const prior = calls.filter((c) => c.url.endsWith('/start')).length;
  expect(
    await host.harness.behavior.callAgentTool(
      'postbox_consultation_start',
      { id: 'consult', projectId: 'other' },
      { threadId: 'caller', projectId: 'project' },
    ),
  ).toMatchObject({ isError: true });
  expect(calls.filter((c) => c.url.endsWith('/start'))).toHaveLength(prior);
});

it.each([true,false])('discards a late native Start readback after revocation (matching=%s)',async matches=>{
  const {cfg,calls}=await engine(execution());
  const epoch=new AbortController();
  let release: ((value:ReturnType<typeof makeThreadResponse>)=>void)|undefined;
  const host=createFakePluginHost({pluginId:'postbox',sdk:{threads:{get:async()=>new Promise<ReturnType<typeof makeThreadResponse>>(resolve=>{release=resolve;})}}});
  hosts.push(host);
  registerConsultationTools(host.bb,{...cfg,ordinaryAvailable:true,signal:epoch.signal,assertCurrent:()=>epoch.signal.throwIfAborted()});
  const pending=host.harness.behavior.callAgentTool('postbox_consultation_start',{id:'consult'},{threadId:'caller',projectId:'project'});
  await expect.poll(()=>Boolean(release)).toBe(true);
  epoch.abort();
  release!(makeThreadResponse({id:'caller',projectId:matches?'project':'stale-project',environmentId:'environment'}));
  expect(await pending).toMatchObject({isError:true,content:[{type:'text',text:expect.stringContaining('ENGINE_NOT_READY')}]});
  expect(calls).toEqual([]);
});

it('bounds and retrieves a schema-valid wire execution larger than the old 256KiB adapter limit', async () => {
  const view = execution();
  // Unicode in citations tests UTF8 wire bytes, not JS character counts.
  const analysis = {
    recommendation: '界'.repeat(4000),
    evidence: Array.from({ length: 20 }, () => ({ claim: 'x', sources: ['界'.repeat(4000)] })),
    assumptions: [],
    risks: ['界'.repeat(4000)],
    confidence: { level: 'low', reason: 'bounded' },
    challengeClaims: [],
    ownerDecisions: [],
    changeMyMind: [],
  };
  const oversized = { ...view, roster: [{ ...view.roster[0]!, status: 'answered', analysis }] };
  const { cfg } = await engine(oversized);
  // Shape fits schema and wire fits512KiB; service separately limits accepted answer16KiB.
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(256 * 1024);
  const result = await runConsultationCli(
    ['progress', '{"id":"consult"}', '--actor', 'owner'],
    cfg,
  );
  expect(result.exitCode, result.stderr).toBe(0);
  const tooBig = await engine({ ...oversized, diagnostics: Array(32).fill('界'.repeat(4000)) });
  expect(
    (await runConsultationCli(['progress', '{"id":"consult"}', '--actor', 'owner'], tooBig.cfg))
      .exitCode,
  ).toBe(1);
});

it('refuses an unsupported native external start locally before an execution-capable endpoint can receive it', async () => {
  const { cfg, calls } = await engine(execution());
  const host = createFakePluginHost({ pluginId: 'postbox' });
  hosts.push(host);
  registerConsultationTools(host.bb, cfg);
  expect(
    await host.harness.behavior.callAgentTool(
      'postbox_consultation_start',
      { id: 'consult', projectId: 'project', environmentId: 'other' },
      { threadId: 'caller', projectId: 'project' },
    ),
  ).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('CONSULTATION_UNSUPPORTED') }],
  });
  expect(calls).toEqual([]);
});

it('times out native caller resolution at5s, aborts it and never forwards a late result', async () => {
  vi.useFakeTimers();
  let release: (value: unknown) => void = () => {};
  let captured: AbortSignal | undefined;
  let done = false;
  const host = createFakePluginHost({ pluginId: 'postbox' });
  hosts.push(host);
  host.harness.sdk.stub('threads.get', (args: never) => {
    captured = (args as { signal: AbortSignal }).signal;
    return new Promise((resolve) => (release = resolve));
  });
  registerConsultationTools(host.bb, {
    baseUrl: 'http://127.0.0.1:1',
    token: '',
    ordinaryAvailable: true,
  });
  const fetches = vi.spyOn(globalThis, 'fetch');
  const job = host.harness.behavior
    .callAgentTool(
      'postbox_consultation_start',
      { id: 'consult' },
      { threadId: 'caller', projectId: 'project' },
    )
    .then((value) => {
      done = true;
      return value;
    });
  try {
    await vi.advanceTimersByTimeAsync(5001);
    expect(done).toBe(true);
    expect(captured?.aborted).toBe(true);
    expect(await job).toMatchObject({ isError: true });
    expect(fetches).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    release(makeThreadResponse({ id: 'caller', projectId: 'wrong', environmentId: 'e' }));
    await job;
    fetches.mockRestore();
  }
});
