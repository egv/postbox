import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import catalog from '../../specs/026-github-crosshost-crews/contracts/mcp.schema.json';
import { canonicalCrewPayload } from '../store/store';
import type {
  SharedArtifact,
  SharedCheck,
  SharedBlocker,
  SharedDesignAuthorization,
  SharedRole,
} from '../domain/shared';

const exec = promisify(execFile);
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const MAX_BYTES = 1024 * 1024;
const definitions = catalog.$defs as Record<string, unknown>;
const routes: Record<string, string> = Object.fromEntries(
  catalog.tools.map((tool) => [tool.name.replace('postbox_shared_', ''), tool.http.path]),
);
function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function object(value: unknown): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid object');
  return value as Record<string, unknown>;
}
/** Private adapter inputs/results use the accepted schema rather than a looser parallel contract. */
function matches(schemaValue: unknown, value: unknown): boolean {
  const schema = object(schemaValue);
  if (typeof schema.$ref === 'string')
    return matches(definitions[schema.$ref.replace('#/$defs/', '')], value);
  if (schema.const !== undefined && schema.const !== value) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (
    schema.type === 'object' ||
    ((schema.properties || schema.required) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value))
  ) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    if (
      Array.isArray(schema.required) &&
      schema.required.some((key) => typeof key !== 'string' || !(key in fields))
    )
      return false;
    if (
      schema.additionalProperties === false &&
      Object.keys(fields).some((key) => !(key in properties))
    )
      return false;
    for (const [key, child] of Object.entries(properties))
      if (key in fields && !matches(child, fields[key])) return false;
  }
  if (schema.type === 'array' || (schema.contains && Array.isArray(value))) {
    if (!Array.isArray(value)) return false;
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
    if (schema.uniqueItems && new Set(value.map(canonicalCrewPayload)).size !== value.length)
      return false;
    if (schema.items && value.some((item) => !matches(schema.items, item))) return false;
    if (schema.contains && !value.some((item) => matches(schema.contains, item))) return false;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false;
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return false;
    if (schema.format === 'date-time' && !Number.isFinite(Date.parse(value))) return false;
    if (schema.format === 'uri') {
      try {
        new URL(value);
      } catch {
        return false;
      }
    }
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') return false;
  if (schema.type === 'integer' && !Number.isInteger(value)) return false;
  if (typeof schema.minimum === 'number' && (typeof value !== 'number' || value < schema.minimum))
    return false;
  if (typeof schema.maximum === 'number' && (typeof value !== 'number' || value > schema.maximum))
    return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((child) => matches(child, value)))
    return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((child) => matches(child, value)))
    return false;
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.filter((child) => matches(child, value)).length !== 1
  )
    return false;
  if (schema.not && matches(schema.not, value)) return false;
  if (
    schema.if &&
    !matches(matches(schema.if, value) ? (schema.then ?? {}) : (schema.else ?? {}), value)
  )
    return false;
  return true;
}
function checked<T>(name: string, value: unknown): T {
  ensure(definitions[name] && matches(definitions[name], value), `invalid ${name}`);
  return value as T;
}
export interface RunnerProfile {
  role: SharedRole;
  provider: string;
  transport: 'cli' | 'mcp';
  executable: string;
  args: string[];
  allowedEnvKeys: string[];
  toolName?: string;
}
export interface RunnerWorkspace {
  id: string;
  root: string;
  repositoryId: string;
  isolation: 'isolated' | 'exclusive';
}
export interface RunnerConfiguration {
  coordinatorUrl: string;
  credentialFile: string;
  scopeId: string;
  capabilities?: string[];
  hostId: string;
  agentId: string;
  maxConcurrent: number;
  workspaces: RunnerWorkspace[];
  profiles: RunnerProfile[];
  acceptedDesignReceiptId?: string;
  artifactOrigins: string[];
}
function safeUrl(value: string): URL {
  const url = new URL(value);
  ensure(
    !url.username && !url.password && !url.hash && !url.search,
    'URL credentials/query/fragment forbidden',
  );
  ensure(
    url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)),
    'non-loopback URL requires HTTPS',
  );
  return url;
}
export function validateRunnerConfiguration(value: unknown): RunnerConfiguration {
  const config = structuredClone(checked<RunnerConfiguration>('RunnerConfiguration', value));
  config.capabilities = config.capabilities ?? [];
  safeUrl(config.coordinatorUrl);
  config.artifactOrigins = config.artifactOrigins.map((origin) => {
    const url = safeUrl(origin);
    ensure(url.pathname === '/', 'artifact origin must be an origin');
    return url.origin;
  });
  ensure(
    new Set(config.profiles.map((profile) => profile.role)).size === config.profiles.length,
    'duplicate profile roles',
  );
  ensure(
    new Set(config.workspaces.map((workspace) => workspace.id)).size === config.workspaces.length,
    'duplicate workspace IDs',
  );
  for (let i = 0; i < config.workspaces.length; i++)
    for (let j = i + 1; j < config.workspaces.length; j++) {
      const left = resolve(config.workspaces[i]!.root);
      const right = resolve(config.workspaces[j]!.root);
      ensure(
        !within(left, right) && !within(right, left),
        'workspace roots must not alias or overlap',
      );
    }
  ensure(isAbsolute(config.credentialFile), 'credential path must be absolute');
  for (const profile of config.profiles) {
    ensure(isAbsolute(profile.executable), 'executable path must be absolute');
    ensure(profile.transport !== 'mcp' || profile.toolName, 'MCP tool required');
    ensure(
      profile.allowedEnvKeys.every(
        (key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/^(NODE_OPTIONS|POSTBOX_|BB_)/.test(key),
      ),
      'unsafe environment key',
    );
  }
  return structuredClone(config);
}
const within = (root: string, path: string) => path === root || path.startsWith(root + sep);
const protectedRoots = [
  join(homedir(), '.bb'),
  join(homedir(), '.aws'),
  join(homedir(), '.ssh'),
  '/Users/egv/dev/bbplugin',
  '/private/tmp/postbox-integration-024',
  '/private/tmp/postbox-storage-025',
  '/private/tmp/bbplugin-continuation',
  '/private/tmp/postbox-github-crews-026',
];
async function canonicalRoot(root: string): Promise<string> {
  ensure(
    isAbsolute(root) && resolve(root) === root && root !== sep,
    'workspace must be a canonical absolute root',
  );
  ensure(
    !protectedRoots.some(
      (protectedRoot) => within(protectedRoot, root) || within(root, protectedRoot),
    ),
    'protected workspace root',
  );
  ensure(!/fleetos/i.test(root), 'protected FleetOS workspace');
  ensure(
    (await realpath(root)) === root && (await lstat(root)).isDirectory(),
    'workspace symlink/canonical root rejected',
  );
  return root;
}
const gitEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
};
async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await exec(
    '/usr/bin/git',
    ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
    { cwd: root, env: gitEnv, maxBuffer: MAX_BYTES },
  );
  return stdout;
}
async function verifyWorkspace(workspace: RunnerWorkspace) {
  await canonicalRoot(workspace.root);
  ensure(
    (await git(workspace.root, ['rev-parse', '--show-toplevel'])).trim() === workspace.root,
    'workspace must be a repository root',
  );
  const gitDirectory = (await git(workspace.root, ['rev-parse', '--absolute-git-dir'])).trim();
  ensure(
    within(workspace.root, await realpath(gitDirectory)),
    'external repository metadata forbidden',
  );
  ensure(
    (await git(workspace.root, ['config', '--local', '--get', 'postbox.repositoryId'])).trim() ===
      workspace.repositoryId,
    'local repository identity mismatch',
  );
}
function sourcePath(path: string) {
  ensure(
    path.length > 0 &&
      path.length <= 1024 &&
      !isAbsolute(path) &&
      !path.includes('\\') &&
      !path.includes('\0') &&
      !path
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '..' ||
            part === '.' ||
            part === '.git' ||
            part === '.aws' ||
            part === '.ssh' ||
            part.startsWith('.env'),
        ),
    'ungranted source path',
  );
}
export interface SourceManifest {
  repositoryId: string;
  baseRevision: string;
  files: Array<{ path: string; digest: string; mode: 'file' | 'executable' | 'deleted' }>;
}
export async function collectSourceManifest(
  root: string,
  repositoryId: string,
  baseRevision: string,
  paths: string[],
): Promise<SourceManifest> {
  await canonicalRoot(root);
  ensure(/^[a-f0-9]{40,64}$/.test(baseRevision), 'invalid base revision');
  paths.forEach(sourcePath);
  ensure(
    new Set(paths).size === paths.length && paths.length > 0 && paths.length <= 10000,
    'invalid path grants',
  );
  const changed = (
    await git(root, ['diff', '--no-ext-diff', '--name-only', '-z', baseRevision, '--'])
  )
    .split('\0')
    .filter(Boolean);
  const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean);
  const delta = [...new Set([...changed, ...untracked])].sort();
  ensure(
    canonicalCrewPayload([...paths].sort()) === canonicalCrewPayload(delta),
    'unlisted source delta or ungranted path',
  );
  const files: SourceManifest['files'] = [];
  for (const path of delta) {
    sourcePath(path);
    const full = join(root, path);
    try {
      const info = await lstat(full);
      ensure(
        info.isFile() && (await realpath(full)) === full,
        'source symlink/special file rejected',
      );
      ensure(info.size <= MAX_BYTES, 'source file too large');
      files.push({
        path,
        digest: digest(await readFile(full)),
        mode: info.mode & 0o111 ? 'executable' : 'file',
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        files.push({ path, digest: digest(''), mode: 'deleted' });
      else throw error;
    }
  }
  return checked<SourceManifest>('SourceManifest', { repositoryId, baseRevision, files });
}
interface Session {
  sessionId: string;
  generation: number;
  scopeId: string;
  expiresAt: string;
  userId: string;
  poolId: string;
  hostId: string;
  agentId: string;
  status: string;
  roles: SharedRole[];
}
interface Invitation {
  messageId: string;
  correlationId: string;
  scopeId: string;
  runId: string;
  kind: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  sourceDigest?: string;
  changeRequestId?: string;
  blocker?: SharedBlocker;
  assignmentId?: string;
}
interface Assignment {
  assignmentId: string;
  kind: 'planning' | 'work' | 'review';
  runId: string;
  scopeId?: string;
  taskId?: string;
  attempt?: number;
  planningAttempt?: number;
  memberId: string;
  sessionId: string;
  generation: number;
  workspaceId: string;
  leaseExpiresAt: string;
  token: string;
  leaseRevision: number;
  processInstanceId: string;
  progressSequence: number;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  context: string;
  requiredChecks?: string[];
  artifacts: SharedArtifact[];
  sourceDigest?: string;
  designAuthorization?: SharedDesignAuthorization;
}
interface Job {
  change?: { requestId: string; affectedTaskIds: string[]; blocker: Record<string, unknown> };
  invitation: Invitation;
  assignment: Assignment;
  profile: RunnerProfile;
  workspace: RunnerWorkspace;
  child?: ChildProcessWithoutNullStreams;
  client?: Client;
  live: boolean;
  waiting: boolean;
  fenced: boolean;
  done: boolean;
  acknowledged: boolean;
  renewSequence: number;
  progressDigest?: string;
  pending?: { operation: string; body: Record<string, unknown> };
  execution?: Promise<void>;
  cancellation?: Promise<void>;
  controller: AbortController;
  stopped?: () => void;
  outputDigest?: string;
}
export interface RunnerOptions {
  now?: () => number;
  mcpClient?: Client;
  onEvent?: (event: Readonly<Record<string, unknown>>) => void;
}
class CoordinatorError extends Error {
  constructor(readonly code: string) {
    super(`coordinator ${code}`);
  }
}
/** Uses our already-spawned minimal-environment process: SDK stdio transport adds inherited env. */
class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private buffer = new ReadBuffer();
  constructor(private child: ChildProcessWithoutNullStreams) {}
  async start() {
    this.child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.buffer.append(chunk);
        let message: JSONRPCMessage | null;
        while ((message = this.buffer.readMessage()) !== null) this.onmessage?.(message);
      } catch {
        this.onerror?.(new Error('invalid provider MCP output'));
        this.child.kill('SIGTERM');
      }
    });
    this.child.on('close', () => this.onclose?.());
    this.child.on('error', () => this.onerror?.(new Error('provider MCP process failure')));
  }
  async send(message: JSONRPCMessage) {
    await new Promise<void>((resolve, reject) =>
      this.child.stdin.write(serializeMessage(message), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM');
  }
}
export class SharedRunner {
  readonly config: RunnerConfiguration;
  readonly events: Array<Record<string, unknown>> = [];
  private bearer = '';
  private session?: Session;
  private bootId = randomUUID();
  private stopped = false;
  private shutdown = new AbortController();
  private stopping?: Promise<void>;
  private initialized = false;
  private heartbeatAt = 0;
  private jobs = new Map<string, Job>();
  private claimRequests = new Map<
    string,
    { body: Record<string, unknown>; profile: RunnerProfile }
  >();
  private seen = new Set<string>();
  private now: () => number;
  private stepping?: Promise<void>;
  constructor(
    config: unknown,
    private options: RunnerOptions = {},
  ) {
    this.config = validateRunnerConfiguration(config);
    this.now = options.now ?? Date.now;
  }
  private event(event: string, details: Record<string, unknown> = {}) {
    const entry = { event, at: new Date(this.now()).toISOString(), ...details };
    this.events.push(entry);
    if (this.events.length > 2000) this.events.shift();
    this.options.onEvent?.(entry);
  }
  private envelope(operation: string, seed: string, correlationId = seed) {
    return {
      contractVersion: '1.0',
      correlationId,
      requestId: digest(`${this.bootId}:${operation}:${seed}`),
    };
  }
  private identity(assignment: Assignment) {
    return {
      runId: assignment.runId,
      sessionId: assignment.sessionId,
      generation: assignment.generation,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
    };
  }
  private async call(
    operation: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    ensure(!this.stopped, 'runner stopped');
    // Retrying transport uncertainty uses exactly the same request envelope, never a new claim/result.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (this.options.mcpClient) {
          const response = await this.options.mcpClient.callTool(
            { name: `postbox_shared_${operation}`, arguments: body },
            undefined,
            { timeout: 10000, signal: this.shutdown.signal },
          );
          ensure(!this.stopped, 'runner stopped');
          const content = response.content as Array<{ type: string; text?: string }>;
          ensure(
            content.length === 1 && content[0]?.type === 'text' && content[0].text,
            'invalid coordinator MCP result',
          );
          const value = object(JSON.parse(content[0].text));
          if (response.isError) throw new CoordinatorError(this.errorCode(value));
          this.validateResponse(operation, value);
          return value;
        }
        ensure(routes[operation], 'unknown coordinator operation');
        const response = await fetch(new URL(routes[operation], this.config.coordinatorUrl), {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10000)]),
          headers: { authorization: `Bearer ${this.bearer}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const text = await boundedText(response);
        ensure(!this.stopped, 'runner stopped');
        const value = object(JSON.parse(text));
        if (!response.ok) throw new CoordinatorError(this.errorCode(value));
        this.validateResponse(operation, value);
        return value;
      } catch (error) {
        if (this.stopped) throw new Error('runner stopped');
        if (error instanceof CoordinatorError || attempt === 1)
          throw error instanceof CoordinatorError
            ? error
            : new Error('coordinator response unknown');
      }
    }
    throw new Error('coordinator response unknown');
  }
  private errorCode(value: Record<string, unknown>): string {
    ensure(matches(definitions.Error, value), 'unknown or invalid coordinator error');
    const code = value.code;
    ensure(typeof code === 'string', 'invalid coordinator error code');
    return code;
  }
  private validateResponse(operation: string, value: unknown) {
    const tool = catalog.tools.find((tool) => tool.name === `postbox_shared_${operation}`);
    ensure(tool && matches(tool.outputSchema, value), 'unknown or invalid coordinator response');
  }
  private async initialize() {
    if (this.initialized) return;
    const credential = await lstat(this.config.credentialFile);
    ensure(
      credential.isFile() &&
        !credential.isSymbolicLink() &&
        (credential.mode & 0o077) === 0 &&
        (!process.getuid || credential.uid === process.getuid()),
      'credential must be an owner-only regular file',
    );
    ensure(
      (await realpath(this.config.credentialFile)) === this.config.credentialFile &&
        credential.size <= 8192,
      'credential canonical path/size invalid',
    );
    this.bearer = (await readFile(this.config.credentialFile, 'utf8')).trim();
    ensure(this.bearer.length > 0 && !/\s/.test(this.bearer), 'invalid credential');
    for (const workspace of this.config.workspaces) {
      ensure(
        !within(workspace.root, this.config.credentialFile),
        'credential cannot be inside shared workspace',
      );
      await verifyWorkspace(workspace);
    }
    for (const profile of this.config.profiles) {
      const executable = await realpath(profile.executable);
      ensure(
        (await stat(executable)).isFile() && (await stat(executable)).mode & 0o111,
        'provider executable invalid',
      );
      profile.executable = executable;
    }
    this.initialized = true;
  }
  private async register() {
    await this.initialize();
    if (this.stopped) return;
    if (this.session) return;
    const session = await this.call('host_register', {
      ...this.envelope('register', this.bootId),
      scopeId: this.config.scopeId,
      hostId: this.config.hostId,
      agentId: this.config.agentId,
      bootId: this.bootId,
      roles: this.config.profiles.map((profile) => profile.role),
      // One validated identity-wide vector, stable across registration retries; grants remain authoritative.
      capabilities: [...this.config.capabilities!],
      workspaceIds: this.config.workspaces.map((workspace) => workspace.id),
      maxConcurrent: this.config.maxConcurrent,
      runnerType: this.config.profiles.some((profile) => profile.transport === 'mcp')
        ? 'mcp'
        : 'cli',
      provider: this.config.profiles
        .map((profile) => profile.provider)
        .join('+')
        .slice(0, 128),
    });
    ensure(
      typeof session.sessionId === 'string' &&
        Number.isInteger(session.generation) &&
        session.scopeId === this.config.scopeId &&
        session.hostId === this.config.hostId &&
        session.agentId === this.config.agentId,
      'invalid registered session identity',
    );
    this.session = session as unknown as Session;
    this.heartbeatAt = this.now();
    this.event('registered', {
      sessionId: this.session.sessionId,
      generation: this.session.generation,
    });
  }
  /** One nonblocking supervisor turn. Provider work proceeds while host/job renewals remain independent. */
  async step(): Promise<void> {
    if (this.stepping) return this.stepping;
    this.stepping = this.turn();
    try {
      await this.stepping;
    } catch (error) {
      if (
        !this.stopped &&
        error instanceof CoordinatorError &&
        error.code === 'STALE_ASSIGNMENT' &&
        this.session
      ) {
        const oldSession = this.session;
        for (const job of this.jobs.values()) {
          job.fenced = true;
          await this.cancel(job);
        }
        await this.settle();
        if (this.stopped) return;
        // An authoritative stale session fences every old envelope. It is not proof that
        // remote workspace/capacity may be released; server-side explicit recovery still owns that.
        this.session = undefined;
        this.bootId = randomUUID();
        this.claimRequests.clear();
        this.event('reconnecting', {
          sessionId: oldSession.sessionId,
          generation: oldSession.generation,
        });
        await this.register();
        return;
      }
      if (!this.stopped) throw error;
    } finally {
      this.stepping = undefined;
    }
  }
  private async turn(): Promise<void> {
    if (this.stopped) return;
    await this.register();
    if (this.stopped) return;
    const session = this.session!;
    if (this.now() - this.heartbeatAt >= 15000) {
      try {
        await this.call('heartbeat', {
          ...this.envelope('heartbeat', String(this.now())),
          scopeId: this.config.scopeId,
          sessionId: session.sessionId,
          generation: session.generation,
          activity: 'Supervising configured jobs',
        });
      } catch (error) {
        await Promise.all(
          [...this.jobs.values()].map(async (job) => {
            job.fenced = true;
            await this.cancel(job);
          }),
        );
        throw error;
      }
      this.heartbeatAt = this.now();
      this.event('heartbeat');
    }
    for (const job of this.jobs.values()) {
      if (job.fenced) continue;
      if (job.pending) await this.submitPending(job);
      else if ((job.done || job.waiting) && !job.acknowledged)
        await this.ack(job, [job.invitation.messageId]);
      if (
        (job.live || job.waiting) &&
        !job.fenced &&
        this.now() >= Date.parse(job.assignment.renewBy) - 1000
      )
        await this.renew(job);
    }
    for (const profile of this.config.profiles) {
      const response = await this.call('inbox', {
        contractVersion: '1.0',
        correlationId: randomUUID(),
        scopeId: this.config.scopeId,
        sessionId: session.sessionId,
        generation: session.generation,
        role: profile.role,
        waitMs: 0,
        limit: 100,
      });
      ensure(Array.isArray(response.deliveries), 'invalid inbox response');
      for (const raw of response.deliveries) {
        const invitation = object(raw) as unknown as Invitation;
        ensure(
          invitation.scopeId === this.config.scopeId && typeof invitation.messageId === 'string',
          'invalid invitation scope',
        );
        if (invitation.kind === 'change_request' && profile.role === 'planner') {
          await this.prepareChange(invitation);
          continue;
        }
        if (invitation.kind === 'assignment_fenced') {
          const job = [...this.jobs.values()].find(
            (job) => job.assignment.assignmentId === invitation.assignmentId,
          );
          if (job) {
            job.fenced = true;
            await this.cancel(job);
          }
          continue;
        }
        const kind =
          profile.role === 'planner'
            ? 'planning_request'
            : profile.role === 'worker'
              ? 'work_available'
              : 'review_available';
        if (invitation.kind !== kind) {
          if (['assignment', 'review_assigned'].includes(invitation.kind)) {
            const job = [...this.jobs.values()].find(
              (job) => job.assignment.assignmentId === invitation.assignmentId,
            );
            if (job?.acknowledged) await this.ack(job, [invitation.messageId]);
          }
          continue;
        }
        if (this.seen.has(invitation.messageId)) continue;
        if (
          [...this.jobs.values()].filter((job) => !job.done && !job.fenced).length >=
          this.config.maxConcurrent
        )
          break;
        await this.claim(invitation, profile);
      }
    }
  }
  private async prepareChange(invitation: Invitation) {
    if (this.seen.has(invitation.messageId) || !invitation.changeRequestId) return;
    const job = [...this.jobs.values()].find(
      (j) =>
        j.assignment.kind === 'planning' &&
        j.assignment.runId === invitation.runId &&
        j.assignment.planningAttempt === invitation.planningAttempt &&
        j.waiting &&
        j.acknowledged &&
        !j.fenced &&
        !j.pending,
    );
    if (!job || !this.executionOpen(job)) return;
    await job.execution;
    const status = await this.call('status', {
      contractVersion: '1.0',
      correlationId: invitation.correlationId,
      runId: invitation.runId,
      sessionId: job.assignment.sessionId,
      generation: job.assignment.generation,
    });
    checked('ControlBusEnvelope', invitation);
    const blocker = checked<SharedBlocker>('Blocker', invitation.blocker);
    const affected = blocker.affectedTaskIds;
    if (
      !affected.length ||
      !affected.every(
        (id) =>
          typeof id === 'string' &&
          (status.tasks as Array<Record<string, unknown>>).some((t) => t.taskId === id),
      )
    )
      return;
    if (!this.executionOpen(job) || this.stopped) return;
    for (const [key, old] of this.jobs) if (old === job) this.jobs.delete(key);
    job.invitation = invitation;
    job.change = {
      requestId: invitation.changeRequestId,
      affectedTaskIds: affected as string[],
      blocker,
    };
    job.waiting = false;
    job.acknowledged = false;
    job.done = false;
    job.controller = new AbortController();
    this.jobs.set(invitation.messageId, job);
    this.seen.add(invitation.messageId);
    job.execution = this.execute(job).catch(() =>
      this.event('provider_change_rejected', { changeRequestId: invitation.changeRequestId }),
    );
  }
  private async claim(invitation: Invitation, profile: RunnerProfile) {
    if (this.stopped) return;
    let request = this.claimRequests.get(invitation.messageId);
    if (!request) {
      const session = this.session!;
      const body: Record<string, unknown> = {
        ...this.envelope('claim', invitation.messageId, invitation.correlationId),
        runId: invitation.runId,
        sessionId: session.sessionId,
        generation: session.generation,
        processInstanceId: randomUUID(),
        invitationMessageId: invitation.messageId,
        ...(profile.role === 'planner'
          ? {
              kind: 'planning',
              expectedPlanningAttempt: invitation.planningAttempt,
              designReviewReceiptId: this.config.acceptedDesignReceiptId,
            }
          : {
              kind: profile.role === 'worker' ? 'work' : 'review',
              taskId: invitation.taskId,
              expectedAttempt: invitation.attempt,
              ...(profile.role === 'reviewer'
                ? { expectedSourceDigest: invitation.sourceDigest }
                : {}),
            }),
      };
      request = { body, profile };
      this.claimRequests.set(invitation.messageId, request);
    }
    try {
      const raw = await this.call('claim', request.body);
      if (this.stopped) return;
      const assignment = checked<Assignment>(
        profile.role === 'planner' ? 'PlanningAssignment' : 'ExecutionAssignment',
        raw,
      );
      ensure(
        assignment.runId === invitation.runId &&
          assignment.sessionId === this.session!.sessionId &&
          assignment.generation === this.session!.generation &&
          assignment.processInstanceId === request.body.processInstanceId &&
          assignment.kind === request.body.kind,
        'assignment identity mismatch',
      );
      ensure(
        profile.role === 'planner'
          ? assignment.planningAttempt === invitation.planningAttempt
          : assignment.taskId === invitation.taskId && assignment.attempt === invitation.attempt,
        'assignment attempt mismatch',
      );
      const workspace = this.config.workspaces.find(
        (workspace) => workspace.id === assignment.workspaceId,
      );
      ensure(workspace, 'assignment workspace not locally granted');
      await verifyWorkspace(workspace);
      if (this.stopped) return;
      if (assignment.kind === 'planning') {
        const authority = assignment.designAuthorization!;
        ensure(
          authority.receiptId === this.config.acceptedDesignReceiptId &&
            authority.scopeId === this.config.scopeId &&
            authority.runId === assignment.runId &&
            authority.decision === 'SHIP',
          'planning authorization mismatch',
        );
      }
      const job: Job = {
        invitation,
        assignment,
        profile,
        workspace,
        live: false,
        waiting: false,
        fenced: false,
        done: false,
        acknowledged: false,
        renewSequence: 0,
        controller: new AbortController(),
      };
      this.jobs.set(invitation.messageId, job);
      this.seen.add(invitation.messageId);
      this.event('claimed', {
        assignmentId: assignment.assignmentId,
        kind: assignment.kind,
        processInstanceId: assignment.processInstanceId,
      });
      job.execution = this.execute(job).catch(() => {
        this.event('provider_result_rejected', { assignmentId: assignment.assignmentId });
      });
    } catch (error) {
      if (this.stopped) {
        this.event('claim_cancelled', { processInstanceId: request.body.processInstanceId });
        return;
      }
      this.event('claim_rejected', {
        code: error instanceof CoordinatorError ? error.code : 'INVALID_OR_UNKNOWN',
      });
      if (
        error instanceof CoordinatorError &&
        [
          'CONFLICT',
          'CAPACITY_EXCEEDED',
          'NOT_READY',
          'STALE_ASSIGNMENT',
          'DESIGN_NOT_ACCEPTED',
          'FORBIDDEN',
        ].includes(error.code)
      )
        return;
      throw error;
    }
  }
  private executionOpen(job: Job) {
    return !this.stopped && !job.fenced && !job.controller.signal.aborted;
  }
  private async canStart(job: Job): Promise<boolean> {
    if (!this.executionOpen(job)) return false;
    const assignment = job.assignment;
    try {
      const status = await this.call('status', {
        contractVersion: '1.0',
        correlationId: job.invitation.correlationId,
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
      });
      if (!this.executionOpen(job)) return false;
      const lease = (status.leases as Array<Record<string, unknown>>).find(
        (lease) => lease.assignmentId === assignment.assignmentId,
      );
      const task = (status.tasks as Array<Record<string, unknown>>).find(
        (task) => task.taskId === assignment.taskId,
      );
      // Status observes lease expiry on the authority's clock; hosts may have clock skew.
      const current =
        status.runId === assignment.runId &&
        status.scopeId === this.config.scopeId &&
        ['planning', 'executing', 'reviewing'].includes(String(status.state)) &&
        lease?.state === 'active' &&
        lease.kind === assignment.kind &&
        lease.sessionId === assignment.sessionId &&
        lease.generation === assignment.generation &&
        lease.processInstanceId === assignment.processInstanceId &&
        lease.workspaceId === assignment.workspaceId &&
        lease.memberId === assignment.memberId &&
        (assignment.kind === 'planning'
          ? lease.planningAttempt === assignment.planningAttempt
          : lease.taskId === assignment.taskId &&
            lease.attempt === assignment.attempt &&
            task?.attempt === assignment.attempt &&
            (assignment.kind !== 'review' || task?.sourceDigest === assignment.sourceDigest));
      if (current) return true;
    } catch {
      /* An unknown or rejected authority read cannot authorize a new process. */
    }
    job.fenced = true;
    job.controller.abort();
    this.event('execution_fenced_before_start', {
      assignmentId: assignment.assignmentId,
      processInstanceId: assignment.processInstanceId,
    });
    return false;
  }
  private async execute(job: Job) {
    if (!this.executionOpen(job)) return;
    const assignment = job.assignment;
    if (assignment.kind === 'planning' && !job.change) {
      const status = await this.call('status', {
        contractVersion: '1.0',
        correlationId: job.invitation.correlationId,
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
      });
      if (Array.isArray(status.tasks) && status.tasks.length) {
        if (!(await this.canStart(job))) return;
        job.waiting = true;
        this.event('coordinator_resumed', {
          assignmentId: assignment.assignmentId,
          planningAttempt: assignment.planningAttempt,
        });
        await this.ack(job, [job.invitation.messageId]);
        return;
      }
    }
    // Tokens/credential/local configuration never enter provider context, including MCP arguments.
    const context = {
      role: job.profile.role,
      ...(job.change ? { change: job.change } : {}),
      assignment: {
        assignmentId: assignment.assignmentId,
        runId: assignment.runId,
        taskId: assignment.taskId,
        attempt: assignment.attempt,
        planningAttempt: assignment.planningAttempt,
        processInstanceId: assignment.processInstanceId,
        context: assignment.context,
        requiredChecks: assignment.requiredChecks ?? [],
        artifacts: assignment.artifacts,
      },
    };
    if (assignment.kind === 'review')
      await this.verifyArtifacts(
        assignment.artifacts,
        assignment.sourceDigest!,
        undefined,
        assignment.requiredChecks,
        undefined,
        job.controller.signal,
      );
    if (!this.executionOpen(job)) return;
    const environment = Object.fromEntries(
      job.profile.allowedEnvKeys.flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]],
      ),
    );
    await verifyWorkspace(job.workspace);
    if (!(await this.canStart(job)) || !this.executionOpen(job)) return;
    // No await between the final local cancellation check and child ownership.
    const child = spawn(job.profile.executable, job.profile.args, {
      cwd: job.workspace.root,
      env: environment,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    job.child = child;
    job.live = true;
    child.once('spawn', () =>
      this.event('provider_started', {
        assignmentId: assignment.assignmentId,
        processInstanceId: assignment.processInstanceId,
        pid: child.pid,
      }),
    );
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const outputHash = createHash('sha256');
    let overflow = false;
    let outputBytes = 0;
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('close', (code, signal) => {
          job.live = false;
          job.stopped?.();
          this.event('provider_exit', {
            assignmentId: assignment.assignmentId,
            processInstanceId: assignment.processInstanceId,
            exitCode: code,
            signal,
            stderrDigest: digest(stderr),
          });
          resolve({ code, signal });
        });
        child.once('error', () => {
          job.live = false;
        });
      },
    );
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(0, 65536);
    });
    child.stdin.on('error', () => {
      /* Exit/transport confirmation determines failure. */
    });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_BYTES) {
        overflow = true;
        child.kill('SIGTERM');
      }
      outputHash.update(chunk);
      job.outputDigest = outputHash.copy().digest('hex');
      if (job.profile.transport === 'cli') {
        stdout = Buffer.concat([stdout, chunk]);
        if (stdout.length > MAX_BYTES) {
          overflow = true;
          child.kill('SIGTERM');
          stdout = stdout.subarray(0, MAX_BYTES);
        }
      }
    });
    let value: unknown;
    if (job.profile.transport === 'mcp') {
      const client = new Client({ name: 'postbox-shared-runner', version: '1.0' });
      job.client = client;
      try {
        await client.connect(new ChildTransport(child), { signal: job.controller.signal });
        const response = await client.callTool(
          { name: job.profile.toolName!, arguments: { context } },
          undefined,
          {
            signal: job.controller.signal,
            timeout: Math.max(
              1,
              Math.min(Date.parse(assignment.continuousDeadlineAt) - this.now(), 86400000),
            ),
          },
        );
        ensure(!response.isError && Array.isArray(response.content), 'provider MCP failure');
        const content = response.content as Array<{ type: string; text?: string }>;
        ensure(
          content.length === 1 &&
            content[0]?.type === 'text' &&
            content[0].text &&
            content[0].text.length <= MAX_BYTES,
          'invalid provider MCP result',
        );
        value = JSON.parse(content[0].text);
      } finally {
        await client.close();
        await this.cancel(job, false);
      }
    } else {
      child.stdin.end(JSON.stringify(context));
      const exit = await closed;
      if (this.stopped || job.fenced) return;
      if (exit.code !== 0 || overflow) {
        if (assignment.kind === 'work') {
          job.pending = {
            operation: 'outcome',
            body: {
              ...this.envelope('outcome', job.invitation.messageId, job.invitation.correlationId),
              ...this.identity(assignment),
              taskId: assignment.taskId,
              attempt: assignment.attempt,
              outcome: 'failed',
              note: 'Configured provider process failed',
              evidenceDigest: digest(
                canonicalCrewPayload({
                  code: exit.code,
                  signal: exit.signal,
                  stdoutDigest: digest(stdout),
                  stderrDigest: digest(stderr),
                  overflow,
                }),
              ),
            },
          };
          await this.submitPending(job);
        }
        return;
      }
      value = JSON.parse(stdout.toString('utf8'));
    }
    if (this.stopped || job.fenced) return;
    const envelope = this.envelope(
      assignment.kind === 'planning'
        ? job.change
          ? 'change_amend'
          : 'plan'
        : assignment.kind === 'work'
          ? 'outcome'
          : 'review',
      job.invitation.messageId,
      job.invitation.correlationId,
    );
    if (assignment.kind === 'planning') {
      const proposal = checked<{ tasks: unknown[] }>('PlannerProposal', value);
      const authority = assignment.designAuthorization!;
      const status = await this.call('status', {
        contractVersion: '1.0',
        correlationId: job.invitation.correlationId,
        runId: assignment.runId,
        sessionId: assignment.sessionId,
        generation: assignment.generation,
      });
      ensure(Number.isInteger(status.revision), 'invalid status revision');
      const proposed = proposal.tasks as Array<{ key: string; dependsOn: string[] }>;
      const terminal = proposed
        .filter((task) => !proposed.some((other) => other.dependsOn.includes(task.key)))
        .map((task) => task.key);
      job.pending = {
        operation: job.change ? 'change_amend' : 'plan',
        body: {
          ...envelope,
          ...this.identity(assignment),
          planningAttempt: assignment.planningAttempt,
          expectedRevision: status.revision,
          designManifestDigest: authority.manifestDigest,
          designReviewReceiptId: authority.receiptId,
          expectedDesignRegistryRevision: authority.registryRevision,
          ...(job.change
            ? {
                changeRequestId: job.change.requestId,
                newTasks: proposal.tasks,
                addDependencies: job.change.affectedTaskIds.map((taskId) => ({
                  taskId,
                  dependsOn: terminal,
                })),
              }
            : { tasks: proposal.tasks }),
        },
      };
    } else if (assignment.kind === 'work') {
      const result = object(value);
      ensure(
        Object.keys(result).every((key) =>
          [
            'outcome',
            'sourceDigest',
            'evidenceDigest',
            'checks',
            'artifacts',
            'note',
            'blocker',
          ].includes(key),
        ),
        'provider may not supply assignment authority',
      );
      const body = {
        ...result,
        ...envelope,
        ...this.identity(assignment),
        taskId: assignment.taskId,
        attempt: assignment.attempt,
      };
      checked('OutcomeInput', body);
      if (result.outcome === 'completed') {
        const checks = result.checks as SharedCheck[];
        ensure(
          new Set(checks.map((check) => check.name)).size === checks.length &&
            assignment.requiredChecks!.every((name) =>
              checks.some((check) => check.name === name && check.status === 'pass'),
            ),
          'required check evidence missing',
        );
        await this.verifyArtifacts(
          result.artifacts as SharedArtifact[],
          result.sourceDigest as string,
          job.workspace,
          assignment.requiredChecks,
          checks,
          job.controller.signal,
        );
      }
      job.pending = { operation: 'outcome', body };
    } else {
      const result = object(value);
      ensure(
        Object.keys(result).every((key) =>
          ['sourceDigest', 'evidenceDigest', 'decision', 'feedback'].includes(key),
        ),
        'provider may not supply review authority',
      );
      ensure(result.sourceDigest === assignment.sourceDigest, 'review source mismatch');
      const body = {
        ...result,
        ...envelope,
        ...this.identity(assignment),
        taskId: assignment.taskId,
        attempt: assignment.attempt,
      };
      checked('ReviewInput', body);
      job.pending = { operation: 'review', body };
    }
    await this.submitPending(job);
  }
  private async submitPending(job: Job) {
    const pending = job.pending;
    if (!pending || this.stopped || job.fenced) return;
    try {
      // A released worker's next operation remains pending while its invitation
      // acknowledgement is uncertain. Later turns retry the same ack before sending it.
      if (pending.operation === 'change_request' && !job.acknowledged) {
        await this.ack(job, [job.invitation.messageId]);
        if (!this.executionOpen(job)) return;
      }
      const result = await this.call(pending.operation, pending.body);
      if (!this.executionOpen(job)) return;
      ensure(
        ['plan', 'change_amend'].includes(pending.operation)
          ? result.runId === job.assignment.runId
          : pending.operation === 'change_request'
            ? typeof result.requestId === 'string'
            : result.taskId === job.assignment.taskId,
        'durable result identity mismatch',
      );
      if (pending.operation === 'outcome')
        ensure(
          result.attempt === job.assignment.attempt &&
            (pending.body.outcome !== 'completed' ||
              result.sourceDigest === pending.body.sourceDigest),
          'durable outcome identity/source mismatch',
        );
      if (
        pending.operation === 'outcome' &&
        pending.body.outcome === 'failed' &&
        pending.body.blocker
      ) {
        job.pending = {
          operation: 'change_request',
          body: {
            ...this.envelope(
              'change_request',
              job.invitation.messageId,
              job.invitation.correlationId,
            ),
            runId: job.assignment.runId,
            blocker: pending.body.blocker,
          },
        };
        await this.submitPending(job);
        return;
      }
      job.pending = undefined;
      if (pending.operation === 'change_amend') job.change = undefined;
      job.done = job.assignment.kind !== 'planning';
      job.waiting = job.assignment.kind === 'planning';
      this.event('reported', {
        assignmentId: job.assignment.assignmentId,
        operation: pending.operation,
      });
      if (!job.acknowledged) await this.ack(job, [job.invitation.messageId]);
    } catch (error) {
      this.event('report_unknown_or_rejected', {
        assignmentId: job.assignment.assignmentId,
        code: error instanceof CoordinatorError ? error.code : 'UNKNOWN',
      });
      if (error instanceof CoordinatorError) {
        job.fenced = true;
        await this.cancel(job);
      }
    }
  }
  private async ack(job: Job, messageIds: string[]) {
    const result = await this.call('inbox_ack', {
      ...this.envelope('ack', messageIds.join(','), job.invitation.correlationId),
      scopeId: this.config.scopeId,
      sessionId: this.session!.sessionId,
      generation: this.session!.generation,
      role: job.profile.role,
      messageIds,
    });
    ensure(
      Array.isArray(result.acknowledged) &&
        messageIds.every((id) => (result.acknowledged as string[]).includes(id)),
      'acknowledgement missing requested delivery',
    );
    job.acknowledged = true;
    this.event('acknowledged', { assignmentId: job.assignment.assignmentId });
  }
  private async renew(job: Job) {
    if (this.stopped || job.fenced || (!job.live && !job.waiting)) return;
    const assignment = job.assignment;
    if (this.now() >= Date.parse(assignment.leaseExpiresAt)) {
      job.fenced = true;
      await this.cancel(job);
      this.event('lease_expired', { assignmentId: assignment.assignmentId });
      return;
    }
    let progressSequence = assignment.progressSequence;
    if (job.outputDigest && job.outputDigest !== job.progressDigest) progressSequence++;
    const progressDigest = job.outputDigest ?? job.progressDigest;
    const body = {
      ...this.envelope('renew', `${assignment.assignmentId}:${job.renewSequence + 1}`),
      ...this.identity(assignment),
      kind: assignment.kind,
      expectedLeaseRevision: assignment.leaseRevision,
      renewSequence: job.renewSequence + 1,
      progressSequence,
      ...(progressDigest ? { progressDigest } : {}),
      processState: job.waiting ? 'waiting' : 'running',
      ...(assignment.kind === 'planning'
        ? { planningAttempt: assignment.planningAttempt }
        : { taskId: assignment.taskId, attempt: assignment.attempt }),
    };
    try {
      const lease = await this.call('lease_renew', body);
      checked('LeaseView', lease);
      ensure(
        lease.assignmentId === assignment.assignmentId &&
          lease.processInstanceId === assignment.processInstanceId &&
          lease.leaseRevision === assignment.leaseRevision + 1,
        'invalid renewal identity',
      );
      Object.assign(assignment, {
        leaseRevision: lease.leaseRevision,
        progressSequence: lease.progressSequence,
        leaseExpiresAt: lease.leaseExpiresAt,
        renewBy: lease.renewBy,
      });
      job.renewSequence++;
      job.progressDigest = progressDigest;
      this.event('renewed', {
        assignmentId: assignment.assignmentId,
        leaseRevision: assignment.leaseRevision,
      });
    } catch {
      job.fenced = true;
      await this.cancel(job);
      this.event('renewal_unknown_or_rejected', { assignmentId: assignment.assignmentId });
    }
  }
  private async artifactBytes(
    uri: string,
    expectedDigest: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    this.shutdown.signal.throwIfAborted();
    signal?.throwIfAborted();
    const url = safeUrl(uri);
    ensure(this.config.artifactOrigins.includes(url.origin), 'artifact origin not granted');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    ensure(response.ok, 'artifact unavailable');
    const bytes = await boundedBytes(response);
    ensure(digest(bytes) === expectedDigest, 'artifact content digest mismatch');
    return bytes;
  }
  private async verifyArtifacts(
    artifacts: SharedArtifact[],
    sourceDigest: string,
    workspace?: RunnerWorkspace,
    requiredChecks: string[] = [],
    checks?: SharedCheck[],
    signal?: AbortSignal,
  ) {
    ensure(
      artifacts.length <= 32 &&
        artifacts.filter((artifact) => artifact.kind === 'source').length === 1,
      'exactly one source artifact required',
    );
    const source = artifacts.find((artifact) => artifact.kind === 'source')!;
    ensure(source.digest === sourceDigest, 'source artifact mismatch');
    const bytes = await this.artifactBytes(source.uri, sourceDigest, signal);
    const manifest = checked<SourceManifest>('SourceManifest', JSON.parse(bytes.toString('utf8')));
    const sorted = {
      ...manifest,
      files: [...manifest.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    };
    ensure(
      canonicalCrewPayload(sorted) === bytes.toString('utf8') &&
        new Set(manifest.files.map((file) => file.path)).size === manifest.files.length,
      'noncanonical source manifest',
    );
    if (workspace) {
      ensure(manifest.repositoryId === workspace.repositoryId, 'source repository mismatch');
      const actual = await collectSourceManifest(
        workspace.root,
        workspace.repositoryId,
        manifest.baseRevision,
        manifest.files.map((file) => file.path),
      );
      ensure(
        canonicalCrewPayload(actual) === canonicalCrewPayload(manifest),
        'source files differ from shared snapshot',
      );
    } else
      ensure(
        this.config.workspaces.some(
          (workspace) => workspace.repositoryId === manifest.repositoryId,
        ),
        'review repository not granted',
      );
    for (const file of manifest.files) {
      sourcePath(file.path);
      if (file.mode === 'deleted') {
        ensure(file.digest === digest(''), 'invalid deletion digest');
        continue;
      }
      const uri = new URL(
        file.path.split('/').map(encodeURIComponent).join('/'),
        new URL('./', source.uri),
      ).href;
      await this.artifactBytes(uri, file.digest, signal);
    }
    const evidence = artifacts.filter((artifact) => artifact.kind === 'evidence');
    ensure(requiredChecks.length === 0 || evidence.length > 0, 'check artifacts required');
    for (const artifact of evidence)
      await this.artifactBytes(artifact.uri, artifact.digest, signal);
    if (checks)
      ensure(
        checks.every((check) =>
          evidence.some((artifact) => artifact.digest === check.evidenceDigest),
        ),
        'check evidence not shared',
      );
  }
  private async cancel(job: Job, abortExecution = true) {
    if (abortExecution) job.controller.abort();
    const child = job.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      job.live = false;
      return;
    }
    if (job.cancellation) return job.cancellation;
    job.cancellation = (async () => {
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      child.kill('SIGTERM');
      await Promise.race([exited, delay(500)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await Promise.race([exited, delay(500)]);
      }
      job.live = false;
      this.event('cancelled', {
        assignmentId: job.assignment.assignmentId,
        processInstanceId: job.assignment.processInstanceId,
        confirmed: child.exitCode !== null || child.signalCode !== null,
      });
    })();
    return job.cancellation;
  }
  async settle(): Promise<void> {
    await Promise.all([...this.jobs.values()].map((job) => job.execution));
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.shutdown.abort();
    if (!this.stopping)
      this.stopping = (async () => {
        await Promise.all([...this.jobs.values()].map((job) => this.cancel(job)));
        // A claim or workspace preflight may still own the active turn.
        await this.stepping?.catch(() => {});
        await Promise.all([...this.jobs.values()].map((job) => this.cancel(job)));
        await this.settle();
      })();
    await this.stopping;
  }
  async run(signal: AbortSignal, pollIntervalMs = 1000): Promise<void> {
    ensure(pollIntervalMs > 0 && pollIntervalMs <= 10000, 'invalid poll interval');
    try {
      await this.register();
      while (!signal.aborted && !this.stopped) {
        try {
          await this.step();
        } catch {
          this.event('supervisor_error');
        }
        await delay(pollIntervalMs, undefined, { signal }).catch(() => {});
      }
    } finally {
      await this.stop();
    }
  }
}
async function boundedText(response: Response): Promise<string> {
  return (await boundedBytes(response)).toString('utf8');
}
async function boundedBytes(response: Response): Promise<Buffer> {
  ensure(
    !response.headers.get('content-length') ||
      Number(response.headers.get('content-length')) <= MAX_BYTES,
    'response too large',
  );
  ensure(response.body, 'missing response body');
  const reader = response.body.getReader();
  let bytes = Buffer.alloc(0);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes = Buffer.concat([bytes, chunk.value]);
      ensure(bytes.length <= MAX_BYTES, 'response too large');
    }
  } finally {
    await reader.cancel();
  }
  return bytes;
}
