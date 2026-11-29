import { mkdir, writeFile, readFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SharedRunner } from '../../src/adapters/shared-runner';
import type { RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { SharedConfiguration, SharedOperation } from '../../src/domain/shared';
import { githubHarness } from './shared-026.github';
import {
  tokens,
  paths,
  envelope,
  scopeInput,
  grantInput,
  mcpResult,
  hash,
  tenant,
} from './shared-026';
import { canonicalCrewPayload } from '../../src/store/store';
const exec = promisify(execFile);
const deferred = () => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
export interface ProtocolEvent {
  operation: string;
  transport: 'http' | 'mcp';
  subject: string;
  status: number;
  requestId?: string;
  correlationId?: string;
  runId?: string;
  taskId?: string;
  assignmentId?: string;
  invitationMessageId?: string;
  designManifestDigest?: string;
  requestDigest?: string;
  tokenFingerprint?: string;
  responseIdentity?: Record<string, unknown>;
  designReviewReceiptId?: string;
  sessionId?: string;
  processInstanceId?: string;
  expectedRevision?: number;
  expectedDesignRegistryRevision?: number;
  planningAttempt?: number;
  generation?: number;
  statusRevision?: number;
  deliveries?: Array<Record<string, unknown>>;
}
/** No seeded run/tasks/claims: both supervisors enter only through private config. */
export async function e2eHarness(
  kind: 'memory' | 'sqlite',
  reverse = false,
  standalone = false,
  automatic = false,
  prerequisiteChange = false,
) {
  const h = await githubHarness(kind);
  // The disposable bootstrap app must not delegate automation alongside the actual source entrypoint.
  if (standalone) await h.services.shared!.webhooks.stop();
  let artifactResource: ReturnType<typeof createServer> | undefined;
  let httpProxyResource: ReturnType<typeof createServer> | undefined;
  let restore: (() => void) | undefined;
  let serverChild: ChildProcess | undefined;
  let serverClosed: Promise<unknown> | undefined;
  const bridges: Array<{
    client: Client;
    transport: StdioClientTransport;
    pid: number | null;
    configFile: string;
  }> = [];
  const closeBridges = async () => {
    for (const resource of bridges) {
      await resource.client.close();
      await resource.transport.close();
    }
    for (const resource of bridges) {
      if (!resource.pid) continue;
      try {
        process.kill(resource.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
        throw error;
      }
      throw Error('Owned bridge child did not settle');
    }
  };
  try {
    const address = h.app.server.address();
    if (!address || typeof address === 'string') throw new Error('coordinator address');
    let coordinatorUrl = 'http://127.0.0.1:' + address.port;
    const root = join(h.root, 'two-hosts');
    await mkdir(root);
    const trace: ProtocolEvent[] = [];
    const faults = {
      dropResponses: new Set<string>(),
      responseBodies: new Map<
        string,
        | 'missing'
        | 'oversize'
        | 'array'
        | 'object'
        | 'error-object'
        | 'notice-missing-blocker'
        | 'notice-bad-blocker'
        | 'notice-cross-kind'
        | 'notice-foreign-affected'
        | 'notice-foreign-run'
        | 'notice-foreign-scope'
        | 'notice-stale-planning'
      >(),
      responseTransport: 'mcp' as 'http' | 'mcp',
    };
    const originalFetch = globalThis.fetch;
    restore = () => {
      globalThis.fetch = originalFetch;
    };
    const calls = new Map(Object.entries(paths).map(([operation, path]) => [path, operation]));
    const record = (
      operation: string,
      transport: 'http' | 'mcp',
      subject: string,
      input: Record<string, unknown>,
      response: Record<string, unknown>,
      status: number,
    ) => {
      const event: ProtocolEvent = { operation, transport, subject, status };
      event.requestDigest = hash(canonicalCrewPayload(input));
      if (typeof input.token === 'string') event.tokenFingerprint = hash(input.token);
      for (const key of [
        'expectedRevision',
        'expectedDesignRegistryRevision',
        'planningAttempt',
        'generation',
      ] as const)
        if (typeof input[key] === 'number') event[key] = input[key];
      for (const key of [
        'requestId',
        'correlationId',
        'runId',
        'taskId',
        'assignmentId',
        'invitationMessageId',
        'designManifestDigest',
        'designReviewReceiptId',
        'sessionId',
        'processInstanceId',
      ] as const)
        if (typeof input[key] === 'string') event[key] = input[key];
      if (operation === 'status' && typeof response.revision === 'number')
        event.statusRevision = response.revision;
      if (operation === 'claim' && status === 200) {
        event.responseIdentity = Object.fromEntries(
          [
            'assignmentId',
            'runId',
            'taskId',
            'planningAttempt',
            'sessionId',
            'generation',
            'processInstanceId',
            'kind',
            'designAuthorization',
          ]
            .filter((key) => response[key] !== undefined)
            .map((key) => [key, response[key]]),
        );
        if (typeof response.token === 'string') event.tokenFingerprint = hash(response.token);
      }
      if (Array.isArray(response.deliveries))
        event.deliveries = response.deliveries as Array<Record<string, unknown>>;
      trace.push(event);
      if (trace.length > 10000) trace.shift();
    };
    globalThis.fetch = async (input, options) => {
      const response = await originalFetch(input, options);
      const url = new URL(String(input));
      const operation = url.origin === coordinatorUrl ? calls.get(url.pathname) : undefined;
      if (operation && typeof options?.body === 'string') {
        const body = JSON.parse(options.body) as Record<string, unknown>;
        const headers = new Headers(options.headers);
        const token = headers.get('authorization')?.replace('Bearer ', '');
        record(
          operation,
          'http',
          token === tokens.contributor ? 'a' : token === tokens.other ? 'b' : 'operator',
          body,
          (await response.clone().json()) as Record<string, unknown>,
          response.status,
        );
        if (response.ok && faults.dropResponses.delete(operation))
          throw new TypeError('owned committed-response-loss fixture');
      }
      return response;
    };
    const gates: Array<{
      host: string;
      role: string;
      context: string;
      attempt?: number;
      entered: ReturnType<typeof deferred>;
      release: ReturnType<typeof deferred>;
      observations: Record<string, unknown>[];
    }> = [];
    const forward = async (
      request: IncomingMessage,
      response: ServerResponse,
      transport: 'http' | 'mcp',
    ) => {
      const operation = calls.get(request.url ?? '');
      if (!operation) {
        response.writeHead(404);
        response.end();
        return;
      }
      // Transparent loopback fault/observation seam, never an MCP service or planner proxy.
      let raw = '';
      for await (const part of request) raw += part;
      const forwarded = await originalFetch(coordinatorUrl + request.url, {
        method: 'POST',
        headers: {
          authorization: request.headers.authorization ?? '',
          'content-type': 'application/json',
        },
        body: raw,
      });
      const body = (await forwarded.json()) as Record<string, unknown>;
      const token = request.headers.authorization?.replace('Bearer ', '');
      const subject =
        token === tokens.contributor ? 'a' : token === tokens.other ? 'b' : 'operator';
      record(operation!, transport, subject, JSON.parse(raw), body, forwarded.status);
      if (forwarded.ok && faults.dropResponses.delete(operation)) {
        response.destroy();
        return;
      }
      const replacement =
        transport === faults.responseTransport && forwarded.ok
          ? faults.responseBodies.get(operation)
          : undefined;
      if (replacement) {
        faults.responseBodies.delete(operation);
        if (replacement.startsWith('notice-')) {
          const changed = structuredClone(body);
          const notice = (changed.deliveries as Array<Record<string, unknown>>).find(
            (n) => n.kind === 'change_request',
          );
          if (notice) {
            if (replacement === 'notice-missing-blocker') delete notice.blocker;
            if (replacement === 'notice-bad-blocker')
              notice.blocker = { reason: 'Malformed untrusted context' };
            if (replacement === 'notice-cross-kind') notice.kind = 'planning_request';
            if (replacement === 'notice-foreign-affected')
              notice.blocker = {
                ...(notice.blocker as Record<string, unknown>),
                affectedTaskIds: ['not-in-current-run'],
              };
            if (replacement === 'notice-foreign-run') notice.runId = 'not-the-current-run';
            if (replacement === 'notice-foreign-scope') notice.scopeId = 'not-the-current-scope';
            if (replacement === 'notice-stale-planning')
              notice.planningAttempt = Number(notice.planningAttempt) + 1;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(changed));
          return;
        }
        if (replacement === 'missing') {
          response.writeHead(204);
          response.end();
          return;
        }
        response.writeHead(replacement === 'error-object' ? 503 : 200, {
          'content-type': 'application/json',
        });
        response.end(
          JSON.stringify(
            replacement === 'array'
              ? []
              : replacement === 'object'
                ? {}
                : replacement === 'error-object'
                  ? { upstream: 'unavailable' }
                  : { padding: 'x'.repeat(1024 * 1024 + 1) },
          ),
        );
        return;
      }
      response.writeHead(forwarded.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const artifacts = createServer(async (request, response) => {
      try {
        if (calls.has(request.url ?? '')) {
          await forward(request, response, 'mcp');
          return;
        }
        if (request.url === '/gate') {
          let raw = '';
          for await (const part of request) raw += part;
          const value = JSON.parse(raw) as Record<string, unknown>;
          const gate = gates.find(
            (g) =>
              g.host === value.host &&
              g.role === value.role &&
              String(value.context).includes(g.context) &&
              (g.attempt === undefined || g.attempt === value.attempt),
          );
          if (gate) {
            gate.observations.push(value);
            gate.entered.resolve();
            await gate.release.promise;
          }
          if (!response.destroyed) response.end('{}');
          return;
        }
        const url = new URL(request.url ?? '/', 'http://fixture');
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.some((p) => !/^[a-zA-Z0-9_.-]+$/.test(p) || p === '..' || p === '.git'))
          throw new Error('unsafe fixture path');
        response.end(await readFile(join(root, 'exports', ...parts)));
      } catch {
        if (!response.destroyed) {
          response.writeHead(404);
          response.end();
        }
      }
    });
    artifactResource = artifacts;
    artifacts.listen(0, '127.0.0.1');
    await once(artifacts, 'listening');
    const artifactAddress = artifacts.address();
    if (!artifactAddress || typeof artifactAddress === 'string')
      throw new Error('artifact address');
    const origin = 'http://127.0.0.1:' + artifactAddress.port;
    const httpProxy = createServer(async (request, response) => {
      try {
        await forward(request, response, 'http');
      } catch {
        response.destroy();
      }
    });
    httpProxyResource = httpProxy;
    httpProxy.listen(0, '127.0.0.1');
    await once(httpProxy, 'listening');
    const httpAddress = httpProxy.address();
    if (!httpAddress || typeof httpAddress === 'string') throw Error('HTTP observation address');
    const httpOrigin = 'http://127.0.0.1:' + httpAddress.port;

    const shared = h.shared as SharedConfiguration;
    if (automatic) {
      const automationCredentialFile = join(root, 'automation.token');
      await writeFile(automationCredentialFile, tokens.operator, { mode: 0o600 });
      shared.automationCredentialFile = automationCredentialFile;
    }
    shared.artifactOrigins = [origin];
    for (const credential of shared.credentials) {
      credential.capabilities = ['unit-a', 'unit-b'];
      if (credential.poolId === 'pool-a')
        credential.workspaces = [
          { id: 'control-a', repositoryId: '20', isolation: 'isolated' },
          { id: 'workspace-a', repositoryId: '20', isolation: 'isolated' },
        ];
    }
    const sdk = (suffix: string) =>
      new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/' + suffix, import.meta.url)
        .href;
    const providerFile = join(root, 'provider.mjs');
    await writeFile(
      providerFile,
      `
import {readFile,writeFile,mkdir,appendFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
const [mode,host,baseRevision,origin,exportsRoot,report]=process.argv.slice(2);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical=value=>JSON.stringify(sort(value));
function sort(value){if(Array.isArray(value))return value.map(sort);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,sort(value[key])]));return value;}
async function perform(context){
 const a=context.assignment;const role=context.role;
 await appendFile(report,JSON.stringify({host,role,assignment:a,pid:process.pid,cwd:process.cwd(),environmentKeys:Object.keys(process.env)})+'\\n');
 let result;
 if(role==='planner' && context.change) result={tasks:[
  {key:'design-prerequisite',title:'Design prerequisite',description:'Design prerequisite unit-b',dependsOn:[],substantial:true,integration:false,role:'worker',capabilities:['unit-b'],reviewCapabilities:['unit-a']},
  {key:'implementation-prerequisite',title:'Implementation prerequisite',description:'Implementation prerequisite unit-a',dependsOn:['design-prerequisite'],substantial:true,integration:false,role:'worker',capabilities:['unit-a'],reviewCapabilities:['unit-b']}
 ]};
 else if(role==='planner') result={tasks:[
  {key:'a',title:'Unit A',description:'Implement unit-a',dependsOn:[],substantial:true,integration:false,role:'worker',capabilities:['unit-a'],reviewCapabilities:['unit-b']},
  {key:'b',title:'Unit B',description:'Implement unit-b',dependsOn:['a'],substantial:true,integration:false,role:'worker',capabilities:['unit-b'],reviewCapabilities:['unit-a']},
  {key:'integration',title:'Integration',description:'Integrate unit-a and unit-b',dependsOn:['a','b'],substantial:true,integration:true,role:'worker',capabilities:['unit-a'],reviewCapabilities:['unit-b']}
 ]};
 else if(role==='worker'){
  await mkdir('src',{recursive:true});const name=a.context.startsWith('Integrate')?'integration':a.context.includes('unit-b')?'unit-b':'unit-a';
  const path='src/'+name+'.mjs';await writeFile(path,'export const value = '+JSON.stringify(name+' attempt '+a.attempt)+';\\n');
  execFileSync(process.execPath,['--check',path],{stdio:'pipe'});
  const changed=execFileSync('/usr/bin/git',['ls-files','--others','--exclude-standard'],{encoding:'utf8'}).trim().split('\\n').filter(Boolean).sort();
  const files=await Promise.all(changed.map(async path=>({path,digest:hash(await readFile(path)),mode:'file'})));
  const manifest=canonical({repositoryId:'20',baseRevision,files});const sourceDigest=hash(manifest);
  const evidence=canonical({command:[process.execPath,'--check',path],exit:0,sourceDigest,taskId:a.taskId,attempt:a.attempt});
  const exportPath=join(exportsRoot,host,a.taskId,String(a.attempt));await mkdir(exportPath,{recursive:true});
  await writeFile(join(exportPath,'manifest.json'),manifest);await writeFile(join(exportPath,'evidence.json'),evidence);
  for(const file of files){await mkdir(join(exportPath,file.path,'..'),{recursive:true});await writeFile(join(exportPath,file.path),await readFile(file.path));}
  const prefix=origin+'/'+host+'/'+a.taskId+'/'+a.attempt;
  result={outcome:'completed',sourceDigest,evidenceDigest:hash(evidence),checks:[{name:'test',status:'pass',evidenceDigest:hash(evidence)}],artifacts:[
   {kind:'source',uri:prefix+'/manifest.json',digest:sourceDigest,shareWithTaskIds:[a.taskId]},
   {kind:'evidence',uri:prefix+'/evidence.json',digest:hash(evidence),shareWithTaskIds:[a.taskId]},
   {kind:'pr',uri:origin+'/pull/'+a.taskId,digest:hash(a.taskId),shareWithTaskIds:[a.taskId]}
  ]};
  if(${prerequisiteChange} && a.context==='Implement unit-a' && a.attempt===0) result={outcome:'failed',note:'Released for bounded technical prerequisite',evidenceDigest:hash(evidence),blocker:{classification:'in_scope_prerequisite',reason:'Independent design then implementation prerequisite required',affectedTaskIds:[a.taskId],evidenceDigest:hash(evidence)}};
 }else{
  const source=a.artifacts.find(artifact=>artifact.kind==='source');if(!source)throw Error('missing granted source');
  const bytes=Buffer.from(await (await fetch(source.uri)).arrayBuffer());if(hash(bytes)!==source.digest)throw Error('source mismatch');
  const manifest=JSON.parse(bytes);for(const file of manifest.files){const url=new URL(file.path,new URL('./',source.uri));const data=Buffer.from(await(await fetch(url)).arrayBuffer());if(hash(data)!==file.digest)throw Error('file mismatch');execFileSync(process.execPath,['--check','--input-type=module'],{input:data,stdio:['pipe','pipe','pipe']});}
  for(const artifact of a.artifacts.filter(artifact=>artifact.kind==='evidence')){const data=Buffer.from(await(await fetch(artifact.uri)).arrayBuffer());if(hash(data)!==artifact.digest)throw Error('check evidence mismatch');const check=JSON.parse(data);if(check.exit!==0||check.sourceDigest!==source.digest||check.taskId!==a.taskId||check.attempt!==a.attempt)throw Error('check evidence source/attempt mismatch');}
  result={decision:'SHIP',feedback:'Independent source bytes rechecked and actual passing check evidence verified',sourceDigest:source.digest,evidenceDigest:hash(canonical({reviewer:host,sourceDigest:source.digest,files:manifest.files,checks:a.requiredChecks}))};
 }
 await fetch(origin+'/gate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({host,role,context:a.context,taskId:a.taskId,assignmentId:a.assignmentId,attempt:a.attempt,pid:process.pid})});
 return result;
}
if(mode==='mcp'){
 const {Server}=await import(${JSON.stringify(sdk('server/index.js'))});const {StdioServerTransport}=await import(${JSON.stringify(sdk('server/stdio.js'))});const {ListToolsRequestSchema,CallToolRequestSchema}=await import(${JSON.stringify(sdk('types.js'))});
 const server=new Server({name:'e2e-fake-provider',version:'1'},{capabilities:{tools:{}}});
 server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[{name:'execute',description:'Configured fake execution',inputSchema:{type:'object',properties:{context:{type:'object'}},required:['context']}}]}));
 server.setRequestHandler(CallToolRequestSchema,async request=>({content:[{type:'text',text:JSON.stringify(await perform(request.params.arguments.context))}]}));
 await server.connect(new StdioServerTransport());
}else{let raw='';for await(const chunk of process.stdin)raw+=chunk;process.stdout.write(JSON.stringify(await perform(JSON.parse(raw))));}
`,
    );
    const configs: Record<string, string> = {};
    const reports: Record<string, string> = {};
    for (const host of ['a', 'b']) {
      const folder = join(root, host);
      await mkdir(folder);
      const credentialFile = join(folder, 'credential');
      await writeFile(credentialFile, host === 'a' ? tokens.contributor : tokens.other, {
        mode: 0o600,
      });
      const workspaces = [];
      for (const id of host === 'a' ? ['control-a', 'workspace-a'] : ['workspace-b']) {
        const workspaceRoot = join(folder, id);
        await mkdir(workspaceRoot);
        await exec('/usr/bin/git', ['init', '--quiet', workspaceRoot]);
        await exec('/usr/bin/git', ['config', '--local', 'postbox.repositoryId', '20'], {
          cwd: workspaceRoot,
        });
        await exec('/usr/bin/git', ['write-tree'], { cwd: workspaceRoot });
        await writeFile(join(workspaceRoot, '.git', 'info', 'exclude'), 'private-note.txt\n');
        await writeFile(join(workspaceRoot, 'private-note.txt'), 'PRIVATE-HOST-SECRET-' + host, {
          mode: 0o600,
        });
        workspaces.push({ id, root: workspaceRoot, repositoryId: '20', isolation: 'isolated' });
      }
      const { stdout } = await exec('/usr/bin/git', ['write-tree'], { cwd: workspaces[0]!.root });
      const mode = (host === 'a') !== reverse ? 'cli' : 'mcp';
      const report = join(folder, 'provider.jsonl');
      reports[host] = report;
      const config = {
        coordinatorUrl: (host === 'a') === reverse ? origin : httpOrigin,
        credentialFile,
        scopeId: 'scope',
        hostId: 'host-' + host,
        agentId: 'agent-' + host,
        maxConcurrent: 2,
        capabilities: [host === 'a' ? 'unit-a' : 'unit-b'],
        workspaces,
        profiles: (host === 'a' ? ['planner', 'worker', 'reviewer'] : ['worker', 'reviewer']).map(
          (role) => ({
            role,
            provider: 'actual-fake-' + mode,
            transport: mode,
            executable: process.execPath,
            args: [providerFile, mode, host, stdout.trim(), origin, join(root, 'exports'), report],
            allowedEnvKeys: [],
            ...(mode === 'mcp' ? { toolName: 'execute' } : {}),
          }),
        ),
        acceptedDesignReceiptId: 'design',
        artifactOrigins: [origin],
      };
      const configFile = join(folder, 'config.json');
      await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
      configs[host] = configFile;
    }
    const launches: Array<{ pid: number | undefined; address: string; output: string }> = [];
    const startStandalone = async () => {
      if (kind !== 'sqlite') throw Error('standalone fixture requires disposable SQLite');
      h.clock.advanceMs(Date.now() - h.clock.now().getTime());
      const replayKeyFile = join(root, 'server-replay.key');
      await writeFile(replayKeyFile, shared.replayKey, { mode: 0o600 });
      const configFile = join(root, 'server.json');
      await writeFile(
        configFile,
        JSON.stringify({
          collaborationId: shared.collaborationId,
          keyId: shared.keyId,
          replayKeyFile,
          credentials: shared.credentials,
          acceptedDesigns: h.acceptedDesigns,
          artifactOrigins: [origin],
          github: h.githubSettings,
          ...(automatic ? { automationCredentialFile: shared.automationCredentialFile } : {}),
        }),
        { mode: 0o600 },
      );
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: process.cwd(),
        env: {
          PATH: process.env.PATH,
          POSTBOX_LISTENER_PROFILE: 'shared',
          SHARED_CONFIG_FILE: configFile,
          POSTBOX_DB: h.dbPath,
          PORT: '0',
          LOG_LEVEL: 'info',
          POSTBOX_SPAWNER: 'none',
          TSX_DISABLE_CACHE: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      serverChild = child;
      serverClosed = once(child, 'close');
      let output = '';
      const endpoint = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill('SIGTERM');
          reject(Error('standalone startup timed out'));
        }, 15_000);
        const finish = (url: string) => {
          clearTimeout(timeout);
          resolve(url);
        };
        child.stdout!.on('data', (bytes) => {
          output = (output + String(bytes)).slice(-64000);
          for (const line of output.split('\n'))
            try {
              const value = JSON.parse(line) as Record<string, unknown>;
              if (typeof value.address === 'string') finish(value.address);
            } catch {
              /* Partial bounded log. */
            }
        });
        child.stderr!.on('data', (bytes) => {
          output = (output + String(bytes)).slice(-64000);
        });
        child.once('close', (code) => {
          clearTimeout(timeout);
          reject(Error('standalone exited ' + code + ': ' + output));
        });
      });
      coordinatorUrl = endpoint;
      launches.push({ pid: child.pid, address: endpoint, output });
    };
    const stopStandalone = async () => {
      if (serverChild && serverChild.exitCode === null && serverChild.signalCode === null)
        serverChild.kill('SIGTERM');
      await serverClosed;
      serverChild = undefined;
    };
    if (standalone) await startStandalone();
    const bridgeLaunches: Array<Record<string, unknown>> = [];
    const bridge = async (configFile: string) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', 'src/cli/shared-mcp.ts', '--config', configFile],
        cwd: process.cwd(),
        env: {
          TSX_DISABLE_CACHE: '1',
          POSTBOX_ACTOR: 'forged-shared-actor',
          POSTBOX_TENANT: tenant,
        },
        stderr: 'pipe',
      });
      const client = new Client({ name: 'actual-shared-bridge-test', version: '1.0' });
      const resource = { client, transport, pid: null as number | null, configFile };
      bridges.push(resource);
      const observation = {
        pid: null as number | null,
        command: process.execPath,
        args: ['--import', 'tsx', 'src/cli/shared-mcp.ts', '--config', configFile],
        stderr: '',
        initialized: false,
      };
      bridgeLaunches.push(observation);
      const start = transport.start.bind(transport);
      transport.start = async () => {
        await start();
        resource.pid = transport.pid;
        observation.pid = transport.pid;
      };
      transport.stderr?.on('data', (bytes) => {
        observation.stderr = (observation.stderr + String(bytes)).slice(-32000);
      });
      await client.connect(transport);
      observation.initialized = true;
      return client;
    };
    const operatorCredential = join(root, 'operator-credential');
    const operatorConfig = join(root, 'operator-config.json');
    await writeFile(operatorCredential, tokens.operator, { mode: 0o600 });
    await writeFile(
      operatorConfig,
      JSON.stringify({
        ...JSON.parse(await readFile(configs.a!, 'utf8')),
        coordinatorUrl: origin,
        credentialFile: operatorCredential,
      }),
      { mode: 0o600 },
    );
    const operator = await bridge(operatorConfig);
    const ownerConfigs: Record<string, string> = {};
    for (const host of ['a', 'b'] as const) {
      const path = join(root, 'owner-' + host + '-config.json');
      await writeFile(
        path,
        JSON.stringify({
          ...JSON.parse(await readFile(configs[host]!, 'utf8')),
          coordinatorUrl: origin,
        }),
        { mode: 0o600 },
      );
      ownerConfigs[host] = path;
    }
    const owners = { a: await bridge(ownerConfigs.a!), b: await bridge(ownerConfigs.b!) };
    const rpc = async (
      operation: SharedOperation,
      input: Record<string, unknown>,
      token: string = tokens.operator,
    ) => {
      const response = await fetch(coordinatorUrl + paths[operation], {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify(input),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const pair = async (
      operation: SharedOperation,
      input: Record<string, unknown>,
      owner: 'a' | 'b' | 'operator' = 'operator',
    ) => {
      const client = owner === 'operator' ? operator : owners[owner];
      const first = await rpc(
        operation,
        input,
        owner === 'a' ? tokens.contributor : owner === 'b' ? tokens.other : tokens.operator,
      );
      const second = await mcpResult(client, operation, input);
      return { first, second };
    };
    const supervisors: Array<{
      host: string;
      runner: Pick<SharedRunner, 'events' | 'stop'>;
      controller: AbortController;
      running: Promise<void>;
    }> = [];
    const errors: string[] = [];
    const start = async (host: 'a' | 'b') => {
      const config = JSON.parse(await readFile(configs[host]!, 'utf8')) as RunnerConfiguration;
      const mcp = (host === 'a') === reverse;
      if (standalone) {
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            'src/cli/shared-runner.ts',
            '--config',
            configs[host]!,
            '--coordinator-transport',
            mcp ? 'mcp' : 'http',
          ],
          {
            cwd: process.cwd(),
            env: { PATH: process.env.PATH, TSX_DISABLE_CACHE: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        const events: SharedRunner['events'] = [];
        let stderr = '';
        let stdout = '';
        child.stdout.on('data', (bytes) => {
          stdout = (stdout + String(bytes)).slice(-32000);
        });
        child.stderr.on('data', (bytes) => {
          stderr += String(bytes);
          const lines = stderr.split('\n');
          stderr = lines.pop()!.slice(-32000);
          for (const line of lines)
            try {
              const event = JSON.parse(line);
              if (event && typeof event.event === 'string') events.push(event);
            } catch {
              /* Runtime warning, never protocol stdout. */
            }
          if (events.length > 2000) events.splice(0, events.length - 2000);
        });
        const controller = new AbortController();
        const running = once(child, 'close').then(([code, signal]) => {
          bridgeLaunches.push({
            host,
            supervisorPid: child.pid,
            coordinatorTransport: mcp ? 'mcp' : 'http',
            code,
            signal,
            stdout,
            stderr,
            settled: true,
          });
          if (!controller.signal.aborted) errors.push('standalone supervisor exited ' + code);
        });
        let stopping: Promise<void> | undefined;
        const runner = {
          events,
          stop: () =>
            (stopping ??= (async () => {
              controller.abort();
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
              const fallback = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
              }, 5000);
              try {
                await running;
              } finally {
                clearTimeout(fallback);
              }
            })()),
        };
        supervisors.push({ host, runner, controller, running });
        bridgeLaunches.push({
          host,
          supervisorPid: child.pid,
          command: process.execPath,
          args: [
            '--import',
            'tsx',
            'src/cli/shared-runner.ts',
            '--config',
            configs[host]!,
            '--coordinator-transport',
            mcp ? 'mcp' : 'http',
          ],
        });
        return runner;
      }
      let client;
      if (mcp) {
        client = await bridge(configs[host]!);
      }
      const runner = new SharedRunner(config, {
        now: standalone ? Date.now : () => h.clock.now().getTime(),
        ...(client ? { mcpClient: client } : {}),
      });
      const controller = new AbortController();
      const running = runner.run(controller.signal, 10).catch((error) => {
        if (!controller.signal.aborted) errors.push(String(error));
      });
      supervisors.push({ host, runner, controller, running });
      return runner;
    };
    const close = async () => {
      try {
        const stopped = supervisors.map(({ runner, controller }) => {
          controller.abort();
          return runner.stop();
        });
        for (const gate of gates) gate.release.resolve();
        await Promise.all(stopped);
        await Promise.all(supervisors.map((s) => s.running));
      } finally {
        await closeBridges();
        httpProxy.closeAllConnections();
        await new Promise<void>((resolve) => httpProxy.close(() => resolve()));
        artifacts.closeAllConnections();
        await new Promise<void>((resolve) => artifacts.close(() => resolve()));
        await stopStandalone();
        restore!();
        await h.close();
        if (process.env.POSTBOX_E2E_FIXTURE_EVIDENCE)
          await appendFile(
            process.env.POSTBOX_E2E_FIXTURE_EVIDENCE,
            JSON.stringify({
              kind,
              reverse,
              standalone,
              automatic,
              root: h.root,
              componentRoot: root,
              event: 'removed',
              trace,
              launches,
              bridgeLaunches,
              bridgePids: bridges.map((b) => b.pid),
              events: supervisors.map((s) => ({ host: s.host, events: s.runner.events })),
              errors,
            }) + '\n',
          );
      }
    };
    const bootstrap = async () => {
      const scope = await pair('scope_put', scopeInput());
      if (scope.first.status !== 200 || scope.second.isError) throw Error('scope setup rejected');
      for (const host of ['a', 'b'] as const) {
        const grant = {
          ...grantInput('grant-' + host),
          poolId: 'pool-' + host,
          roles: host === 'a' ? ['planner', 'worker', 'reviewer'] : ['worker', 'reviewer'],
          capabilities: [host === 'a' ? 'unit-a' : 'unit-b'],
          workspaces: shared.credentials.find((c) => c.poolId === 'pool-' + host)!.workspaces,
        };
        const result = await pair('grant_put', grant, host);
        if (result.first.status !== 200 || result.second.isError)
          throw Error('grant setup rejected');
      }
      if (automatic && !standalone) h.services.shared!.webhooks.start();
    };
    if (process.env.POSTBOX_E2E_FIXTURE_EVIDENCE)
      await appendFile(
        process.env.POSTBOX_E2E_FIXTURE_EVIDENCE,
        JSON.stringify({
          kind,
          reverse,
          standalone,
          automatic,
          root: h.root,
          componentRoot: root,
          event: 'created',
        }) + '\n',
      );
    return {
      ...h,
      root,
      get coordinatorUrl() {
        return coordinatorUrl;
      },
      origin,
      configs,
      ownerConfigs,
      reports,
      trace,
      errors,
      rpc,
      pair,
      start,
      supervisors,
      bootstrap,
      close,
      launches,
      bridge,
      bridgeLaunches,
      owners,
      operator,
      transportFaults: faults,
      restartStandalone: async () => {
        await stopStandalone();
        await startStandalone();
      },
      stop: async (host: string) => {
        const supervisor = supervisors.filter((s) => s.host === host).at(-1)!;
        supervisor.controller.abort();
        await supervisor.runner.stop();
        await supervisor.running;
        return supervisor.runner;
      },
      hold: (host: string, role: string, context: string, attempt?: number) => {
        const gate = {
          host,
          role,
          context,
          attempt,
          entered: deferred(),
          release: deferred(),
          observations: [] as Record<string, unknown>[],
        };
        gates.push(gate);
        return gate;
      },
      report: async (host: string) =>
        (await readFile(reports[host]!, 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      admit: async () => {
        const input = {
          ...envelope('watcher-b'),
          scopeId: 'scope',
          parentIssueId: '30',
          parentIssueNumber: 1,
        };
        const [first, second] = await Promise.all([
          rpc('admit', { ...input, requestId: 'watcher-a' }, tokens.contributor),
          mcpResult(owners.b, 'admit', input),
        ]);
        return { first, second };
      },
    };
  } catch (error) {
    await closeBridges();
    if (serverChild && serverChild.exitCode === null && serverChild.signalCode === null)
      serverChild.kill('SIGTERM');
    await serverClosed;
    if (httpProxyResource?.listening) {
      httpProxyResource.closeAllConnections();
      await new Promise<void>((resolve) => httpProxyResource!.close(() => resolve()));
    }
    if (artifactResource?.listening) {
      artifactResource.closeAllConnections();
      await new Promise<void>((resolve) => artifactResource!.close(() => resolve()));
    }
    restore?.();
    await h.close();
    throw error;
  }
}
export type E2EHarness = Awaited<ReturnType<typeof e2eHarness>>;
