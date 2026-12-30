import { appendFile, mkdtemp, mkdir, realpath, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { SharedConfiguration } from '../../src/domain/shared';
import { hash, tokens, envelope } from './shared-026';
import { coordinationHarness } from './shared-026.coordination';
import { canonicalCrewPayload } from '../../src/store/store';
import { inProcessApp, inProcessFetch } from './in-process-fetch';

const exec = promisify(execFile);
/** S4 uses retained S2 component fixtures; S5 owns real admission/plan integration. */
export async function runnerHarness(
  kind: 'memory' | 'sqlite' = 'memory',
  planning = false,
  options: { inProcess?: boolean } = {},
) {
  const h = await coordinationHarness(kind, planning, options);
  const appRoute = options.inProcess ? inProcessApp(h.app) : undefined;
  const baseUrl = appRoute?.origin ?? h.baseUrl;
  let artifactRoute: ReturnType<typeof inProcessFetch> | undefined;
  let ownedRoot: string | undefined;
  let ownedServer: ReturnType<typeof createServer> | undefined;
  try {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'shared-026-runner-'));
    ownedRoot = root;
    if (process.env.POSTBOX_RUNNER_FIXTURE_EVIDENCE)
      await appendFile(
        process.env.POSTBOX_RUNNER_FIXTURE_EVIDENCE,
        JSON.stringify({ event: 'created', root, componentRoot: h.root }) + '\n',
      );
    const files = new Map<string, string>();
    const artifactGates = new Map<string, ReturnType<typeof runnerGate>>();
    const artifacts = createServer(async (request, response) => {
      const path = files.get(request.url ?? '');
      if (!path) {
        response.writeHead(404);
        response.end();
        return;
      }
      await artifactGates.get(request.url ?? '')?.wait();
      if (!response.destroyed) response.end(await readFile(path));
    });
    ownedServer = artifacts;
    artifactRoute = options.inProcess
      ? inProcessFetch(async (request) => {
          const pathName = new URL(request.url).pathname;
          const path = files.get(pathName);
          if (!path) return new Response(null, { status: 404 });
          await artifactGates.get(pathName)?.wait();
          return new Response(new Uint8Array(await readFile(path)));
        })
      : undefined;
    let origin = artifactRoute?.origin ?? '';
    if (!options.inProcess) {
      artifacts.listen(0, '127.0.0.1');
      await once(artifacts, 'listening');
      const address = artifacts.address();
      if (!address || typeof address === 'string') throw new Error('artifact address');
      origin = 'http://127.0.0.1:' + address.port;
    }
    (h.shared as SharedConfiguration).artifactOrigins!.push(origin);
    const workspaceRoot = join(root, 'repo');
    await mkdir(workspaceRoot);
    await exec('/usr/bin/git', ['init', '--quiet', workspaceRoot]);
    const { stdout } = await exec('/usr/bin/git', ['write-tree'], { cwd: workspaceRoot });
    const baseRevision = stdout.trim();
    await exec('/usr/bin/git', ['config', '--local', 'postbox.repositoryId', '20'], {
      cwd: workspaceRoot,
    });
    const credentialFile = join(root, 'credential');
    await writeFile(credentialFile, tokens.contributor, { mode: 0o600 });
    const report = join(root, 'provider-report.json');
    const providerFile = join(root, 'provider.mjs');
    const provider = `
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
let input=''; for await (const part of process.stdin) input+=part;
const context=JSON.parse(input);
await writeFile(process.argv[2], JSON.stringify({context, args:process.argv.slice(3), env:process.env, cwd:process.cwd(), pid:process.pid}));
if(process.argv.includes('fail')) process.exit(7);
if(process.argv.includes('hang')) await new Promise(()=>{});
if(process.argv.includes('delay')) await new Promise(resolve=>setTimeout(resolve,2000));
const result=JSON.parse(await readFile(process.argv[3], 'utf8'));
if(context.assignment.taskId && Array.isArray(result.artifacts)) result.artifacts=result.artifacts.map(artifact=>({...artifact,shareWithTaskIds:[context.assignment.taskId]}));
process.stdout.write(JSON.stringify(result));
`;
    await writeFile(providerFile, provider);
    const resultFile = join(root, 'result.json');
    const config = {
      coordinatorUrl: baseUrl,
      credentialFile,
      scopeId: 'scope',
      capabilities: ['typescript'],
      hostId: 'host-a',
      agentId: 'agent-a',
      maxConcurrent: 2,
      workspaces: [
        { id: 'workspace-a', root: workspaceRoot, repositoryId: '20', isolation: 'isolated' },
        {
          id: 'workspace-control',
          root: join(root, 'control'),
          repositoryId: '20',
          isolation: 'isolated',
        },
      ],
      profiles: [
        {
          role: planning ? 'planner' : 'worker',
          provider: 'fake',
          transport: 'cli',
          executable: process.execPath,
          args: [providerFile, report, resultFile],
          allowedEnvKeys: [],
        },
      ],
      acceptedDesignReceiptId: 'design',
      artifactOrigins: [origin],
    };
    await mkdir(config.workspaces[1]!.root);
    await exec('/usr/bin/git', ['init', '--quiet', config.workspaces[1]!.root]);
    await exec('/usr/bin/git', ['config', '--local', 'postbox.repositoryId', '20'], {
      cwd: config.workspaces[1]!.root,
    });
    config.workspaces = config.workspaces.filter(
      (w) => w.id === (planning ? 'workspace-control' : 'workspace-a'),
    );
    // No fake claims: supervisors must discover the existing invitation and claim it over HTTP.
    const source = 'export const safe = true;\n';
    await mkdir(join(workspaceRoot, 'src'));
    await writeFile(join(workspaceRoot, 'src/change.ts'), source);
    const manifest = canonicalCrewPayload({
      repositoryId: '20',
      baseRevision,
      files: [{ path: 'src/change.ts', digest: hash(source), mode: 'file' }],
    });
    const evidence = canonicalCrewPayload({
      command: 'fake-check',
      exit: 0,
      sourceDigest: hash(manifest),
    });
    const snapshot = join(root, 'snapshot');
    await mkdir(join(snapshot, 'src'), { recursive: true });
    await writeFile(join(snapshot, 'manifest.json'), manifest);
    await writeFile(join(snapshot, 'evidence.json'), evidence);
    await writeFile(join(snapshot, 'src/change.ts'), source);
    for (const name of ['manifest.json', 'evidence.json', 'src/change.ts'])
      files.set('/runner/' + name, join(snapshot, name));
    const outcome = {
      outcome: 'completed',
      sourceDigest: hash(manifest),
      evidenceDigest: hash(evidence),
      checks: [{ name: 'test', status: 'pass', evidenceDigest: hash(evidence) }],
      artifacts: [
        {
          uri: origin + '/runner/manifest.json',
          digest: hash(manifest),
          kind: 'source',
          shareWithTaskIds: [] as string[],
        },
        {
          uri: origin + '/runner/evidence.json',
          digest: hash(evidence),
          kind: 'evidence',
          shareWithTaskIds: [] as string[],
        },
      ],
    };
    const proposal = {
      tasks: [
        {
          key: 'build',
          title: 'Build',
          description: 'Scoped implementation',
          dependsOn: [],
          substantial: true,
          integration: false,
          role: 'worker',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
        },
        {
          key: 'integrate',
          title: 'Integrate',
          description: 'Integrate',
          dependsOn: ['build'],
          substantial: true,
          integration: true,
          role: 'worker',
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
        },
      ],
    };
    await writeFile(resultFile, JSON.stringify(planning ? proposal : outcome));
    async function close() {
      try {
        for (const gate of artifactGates.values()) gate.release();
        if (artifacts.listening) {
          artifacts.closeAllConnections();
          await new Promise<void>((resolve) => artifacts.close(() => resolve()));
        }
        artifactRoute?.close();
        appRoute?.close();
        await h.close();
      } finally {
        await rm(root, { recursive: true, force: true });
        if (process.env.POSTBOX_RUNNER_FIXTURE_EVIDENCE)
          await appendFile(
            process.env.POSTBOX_RUNNER_FIXTURE_EVIDENCE,
            JSON.stringify({ event: 'removed', root, componentRoot: h.root }) + '\n',
          );
      }
    }
    return {
      ...h,
      baseUrl,
      inProcess: options.inProcess ?? false,
      root,
      componentRoot: h.root,
      workspaceRoot,
      credentialFile,
      resultFile,
      report,
      providerFile,
      config,
      outcome,
      proposal,
      baseRevision,
      close,
      holdArtifact: (path = '/runner/manifest.json') => {
        const gate = runnerGate();
        artifactGates.set(path, gate);
        return gate;
      },
      reportData: async () => JSON.parse(await readFile(report, 'utf8')) as Record<string, unknown>,
    };
  } catch (error) {
    if (ownedServer?.listening) {
      ownedServer.closeAllConnections();
      await new Promise<void>((resolve) => ownedServer!.close(() => resolve()));
    }
    artifactRoute?.close();
    appRoute?.close();
    await h.close();
    if (ownedRoot) await rm(ownedRoot, { recursive: true, force: true });
    throw error;
  }
}

export async function mcpProfile(h: Awaited<ReturnType<typeof runnerHarness>>) {
  const path = join(h.root, 'mcp-provider.mjs');
  const moduleUrl = (suffix: string) =>
    new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/' + suffix, import.meta.url)
      .href;
  await writeFile(
    path,
    `
import {Server} from ${JSON.stringify(moduleUrl('server/index.js'))};
import {StdioServerTransport} from ${JSON.stringify(moduleUrl('server/stdio.js'))};
import {CallToolRequestSchema,ListToolsRequestSchema} from ${JSON.stringify(moduleUrl('types.js'))};
import {readFile,writeFile} from 'node:fs/promises';
const server=new Server({name:'actual-fake-provider',version:'1.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'execute',inputSchema:{type:'object'}}]}));
server.setRequestHandler(CallToolRequestSchema,async(request)=>{
 await writeFile(process.argv[2],JSON.stringify({context:request.params.arguments.context,args:process.argv.slice(3),env:process.env,cwd:process.cwd(),pid:process.pid}));
 if(process.argv.includes('disconnect')) process.exit(7);
 if(process.argv.includes('delay')) await new Promise(resolve=>setTimeout(resolve,2000));
 const result=JSON.parse(await readFile(process.argv[3],'utf8'));
 if(request.params.arguments.context.assignment.taskId && Array.isArray(result.artifacts)) result.artifacts=result.artifacts.map(artifact=>({...artifact,shareWithTaskIds:[request.params.arguments.context.assignment.taskId]}));
 return {content:[{type:'text',text:JSON.stringify(result)}]};
});
await server.connect(new StdioServerTransport());
`,
  );
  h.config.profiles[0] = {
    ...h.config.profiles[0]!,
    transport: 'mcp',
    args: [path, h.report, h.resultFile],
    ...{ toolName: 'execute' },
  };
}
export async function coordinatorProxy(
  h: Awaited<ReturnType<typeof runnerHarness>>,
  intercept: (
    path: string,
    body: Record<string, unknown>,
    response: import('node:http').ServerResponse,
  ) => Promise<boolean>,
) {
  if (h.inProcess) {
    const route = inProcessFetch(async (request) => {
      const path = new URL(request.url).pathname;
      const input = await request.text();
      const body = JSON.parse(input) as Record<string, unknown>;
      let status = 200;
      let headers: Record<string, string> = {};
      let output = '';
      let destroyed = false;
      const response = {
        writeHead(code: number, values: Record<string, string>) {
          status = code;
          headers = values;
        },
        end(value = '') {
          output = value;
        },
        destroy() {
          destroyed = true;
        },
        socket: {
          destroy: () => {
            destroyed = true;
          },
        },
        get destroyed() {
          return destroyed;
        },
      } as unknown as import('node:http').ServerResponse;
      if (await intercept(path, body, response)) {
        if (destroyed) throw new TypeError('fetch failed');
        return new Response(output, { status, headers });
      }
      return fetch(h.baseUrl + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: request.headers.get('authorization') ?? '',
        },
        body: input,
      });
    });
    return { url: route.origin, close: async () => route.close() };
  }
  const server = createServer(async (request, response) => {
    let input = '';
    for await (const part of request) input += part;
    const body = JSON.parse(input) as Record<string, unknown>;
    if (await intercept(request.url!, body, response)) return;
    const upstream = await fetch(h.baseUrl + request.url!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: request.headers.authorization ?? '',
      },
      body: input,
    });
    response.writeHead(upstream.status, { 'content-type': 'application/json' });
    response.end(await upstream.text());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('proxy address');
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Hold a real transport response; no fabricated assignments or injected runner identity. */
export function runnerGate() {
  let entered = () => {};
  let release = () => {};
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered: reached,
    release,
    wait: async () => {
      entered();
      await resumed;
    },
  };
}
export async function gatedRunnerClaim(
  h: Awaited<ReturnType<typeof runnerHarness>>,
  mode: 'cli' | 'mcp',
) {
  const gate = runnerGate();
  if (mode === 'mcp') {
    const client = await h.loopbackMcp(tokens.contributor);
    const original = client.callTool.bind(client);
    client.callTool = async (...args: Parameters<typeof client.callTool>) => {
      const result = await original(...args);
      if (args[0].name === 'postbox_shared_claim') await gate.wait();
      return result;
    };
    return {
      gate,
      options: { mcpClient: client },
      coordinatorUrl: h.baseUrl,
      close: async () => {
        gate.release();
      },
    };
  }
  const proxy = await coordinatorProxy(h, async (path, body, response) => {
    if (path !== '/v1/shared/claims') return false;
    const upstream = await fetch(h.baseUrl + path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.contributor,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const bytes = await upstream.text();
    await gate.wait();
    if (!response.destroyed) {
      response.writeHead(upstream.status, { 'content-type': 'application/json' });
      response.end(bytes);
    }
    return true;
  });
  return {
    gate,
    options: {},
    coordinatorUrl: proxy.url,
    close: async () => {
      gate.release();
      await proxy.close();
    },
  };
}
export async function fenceRunnerAssignment(
  h: Awaited<ReturnType<typeof runnerHarness>>,
  kind: 'work' | 'review',
) {
  const status = await h.request('status', {
    contractVersion: '1.0',
    correlationId: 'prelaunch-fence',
    runId: h.runId,
  });
  if (status.status !== 200) throw new Error('operator status failed');
  const lease = (
    status.body.leases as Array<{
      assignmentId: string;
      kind: string;
      state: string;
      leaseRevision: number;
    }>
  ).find((lease) => lease.kind === kind && lease.state === 'active');
  if (!lease) throw new Error('expected active real claimed assignment');
  const recovered = await h.request('recover', {
    ...envelope('prelaunch-recover'),
    runId: h.runId,
    expectedRevision: status.body.revision,
    assignmentId: lease.assignmentId,
    expectedLeaseRevision: lease.leaseRevision,
    proofKind: 'verified_stop',
    proofEvidenceDigest: hash(
      'synthetic operator observed no provider before held claim/preflight',
    ),
    note: 'Synthetic fixture: local provider has not started during held claim/preflight',
  });
  if (recovered.status !== 200)
    throw new Error('operator recovery failed: ' + JSON.stringify(recovered.body));
  return lease.assignmentId;
}
