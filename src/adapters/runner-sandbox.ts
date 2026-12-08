import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { connect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

export interface RunnerSandboxPolicy {
  mode: 'none' | 'bwrap' | 'docker';
  allowEnv?: string[];
  provider?: string;
  egressAllow?: string[];
  restrictNetwork?: boolean;
  dockerImage?: string;
  memoryLimitMb?: number;
  pidsLimit?: number;
}

export interface SandboxCommandSpec {
  executable: string;
  args: string[];
  worktreePath: string;
  slotRoot: string;
  env?: NodeJS.ProcessEnv;
  runtimeExecutable?: string;
  dockerContainerName?: string;
  egressSocket?: string;
}

const systemEnv = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'PATHEXT',
  'COMSPEC',
];
const providerEnv: ReadonlyMap<string, readonly string[]> = new Map([
  ['claude-code', ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']],
  ['codex', ['OPENAI_API_KEY', 'CODEX_API_KEY']],
]);
const envKey = /^[A-Za-z_][A-Za-z0-9_]*$/;
const sandboxPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const sandboxHome = '/run/postbox-home';
const sandboxProvider = '/run/postbox-provider';
const sandboxEgressNode = '/run/postbox-egress-node';
const systemDirectories = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];
const systemConfiguration = [
  '/etc/ld.so.cache',
  '/etc/ssl/certs',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/nsswitch.conf',
];
const exec = promisify(execFile);

const proxyUrl = 'http://127.0.0.1:3128';
const proxySocket = '/run/postbox-egress.sock';

// Only loopback is available in the sandbox. Relay conventional proxy clients to the host broker.
const proxyLauncher = `
import { spawn } from 'node:child_process';
import { createServer, connect } from 'node:net';
const [executable, ...args] = process.argv.slice(1);
const server = createServer(client => {
  const peer = connect(${JSON.stringify(proxySocket)});
  client.on('error', () => peer.destroy());
  peer.on('error', () => client.destroy());
  client.on('close', () => peer.destroy());
  peer.on('close', () => client.destroy());
  client.pipe(peer).pipe(client);
});
server.listen(3128, '127.0.0.1', () => {
  server.unref();
  const child = spawn(executable, args, { stdio: 'inherit' });
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  process.on('SIGINT', () => child.kill('SIGINT'));
  child.on('error', () => process.exit(1));
  child.on('close', code => process.exit(code ?? 1));
});`;

function normalizedHost(host: string) {
  return host.replace(/^\[|\]$/g, '').toLowerCase();
}

export async function openSandboxEgress(hosts: string[]) {
  const allowed = new Set(hosts.map(normalizedHost));
  const directory = await mkdtemp('/tmp/postbox-egress-');
  const path = join(directory, 'proxy.sock');
  const server = createServer((incoming, outgoing) => {
    let url: URL;
    try {
      url = new URL(incoming.url ?? '');
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    if (
      url.protocol !== 'http:' ||
      url.username ||
      url.password ||
      !allowed.has(normalizedHost(url.hostname))
    ) {
      outgoing.writeHead(403).end();
      return;
    }
    const headers: IncomingHttpHeaders = { ...incoming.headers, host: url.host };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = request(
      url,
      {
        agent: false,
        method: incoming.method,
        headers,
        timeout: 60_000,
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => outgoing.destroy());
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  });
  server.on('connect', (incoming, client, head) => {
    const authority = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$/i.exec(incoming.url ?? '');
    const host = normalizedHost(authority?.[1] ?? '');
    const port = Number(authority?.[2]);
    if (!authority || !allowed.has(host) || !port || port > 65535) {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = connect(port, host, () => {
      upstream.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });
  const clients = new Set<Socket>();
  server.maxConnections = 64;
  server.on('connection', (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => client.destroy());
  });
  try {
    await new Promise<void>((ready, reject) => {
      server.once('error', reject);
      server.listen(path, ready);
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    async close() {
      for (const client of clients) client.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function scrubRunnerEnv(
  hostEnv: NodeJS.ProcessEnv,
  policy: Pick<RunnerSandboxPolicy, 'allowEnv' | 'provider'> & { includeSystemEnv?: boolean } = {},
): Record<string, string> {
  const allowed = new Set([
    ...(policy.includeSystemEnv === false ? [] : systemEnv),
    ...(providerEnv.get(policy.provider ?? '') ?? []),
    ...(policy.allowEnv ?? []),
  ]);
  return Object.fromEntries(
    [...allowed].flatMap((key) => {
      const value = hostEnv[key];
      return envKey.test(key) && Object.hasOwn(hostEnv, key) && typeof value === 'string'
        ? [[key, value]]
        : [];
    }),
  );
}

function contains(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

function overlaps(left: string, right: string): boolean {
  return contains(left, right) || contains(right, left);
}

function optionalEntry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function canonicalDirectory(path: string): Promise<void> {
  if (
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !(await optionalEntry(path))?.isDirectory() ||
    (await realpath(path)) !== path
  )
    throw new Error('Sandbox requires a canonical directory without symlinks');
}

function validateMountTarget(path: string) {
  if (
    [
      ...systemDirectories,
      ...systemConfiguration,
      '/dev',
      '/proc',
      '/sys',
      sandboxHome,
      sandboxProvider,
      sandboxEgressNode,
      proxySocket,
    ].some((reserved) => overlaps(reserved, path)) ||
    contains(path, '/tmp')
  )
    throw new Error('Workspace mount overlaps a reserved sandbox path');
}

async function readGitLink(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid sandbox Git metadata file');
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buffer);
    const value = buffer
      .subarray(0, bytesRead)
      .toString('utf8')
      .replace(/[\r\n]+$/, '');
    if (bytesRead >= buffer.length || !value || /[\0\r\n]/.test(value))
      throw new Error('Invalid sandbox Git metadata pointer');
    return value;
  } finally {
    await file.close();
  }
}

async function linkedGitMounts(worktree: string): Promise<string[]> {
  const marker = join(worktree, '.git');
  const info = await optionalEntry(marker);
  if (!info || info.isDirectory()) return [];
  if (!info.isFile()) throw new Error('Invalid sandbox workspace Git entry');

  const pointer = await readGitLink(marker);
  if (!pointer.startsWith('gitdir: ') || pointer.length === 8)
    throw new Error('Invalid sandbox worktree Git directory pointer');
  const linkPath = pointer.slice(8);
  const gitDir = resolve(worktree, linkPath);
  const worktrees = dirname(gitDir);
  const common = dirname(worktrees);
  if (
    basename(worktrees) !== 'worktrees' ||
    overlaps(common, worktree) ||
    contains(common, homedir()) ||
    ['.ssh', '.aws'].some((name) => contains(join(homedir(), name), common))
  )
    throw new Error('Unsafe sandbox worktree Git directory');
  await canonicalDirectory(gitDir);
  validateMountTarget(common);
  if (
    (await realpath(isAbsolute(linkPath) ? linkPath : `${worktree}/${linkPath}`)) !== gitDir ||
    resolve(gitDir, await readGitLink(join(gitDir, 'gitdir'))) !== marker ||
    resolve(gitDir, await readGitLink(join(gitDir, 'commondir'))) !== common
  )
    throw new Error('Sandbox Git metadata does not belong to the granted worktree');

  const objects = join(common, 'objects');
  const refs = join(common, 'refs');
  await canonicalDirectory(objects);
  await canonicalDirectory(refs);
  const mounts = [objects, refs];
  // The host owns shared Git writes. Expose read access to repository history and the selected index.
  // Config, hooks, and the worktrees directory would disclose host settings or neighboring slots.
  for (const [directory, name, required] of [
    [gitDir, 'HEAD', true],
    [gitDir, 'commondir', true],
    [gitDir, 'gitdir', true],
    [gitDir, 'index', false],
    [common, 'packed-refs', false],
    [common, 'shallow', false],
  ] as const) {
    const path = join(directory, name);
    const entry = await optionalEntry(path);
    if (!entry && !required) continue;
    if (!entry?.isFile() || entry.nlink !== 1) throw new Error('Invalid sandbox Git metadata file');
    mounts.push(path);
  }
  return mounts;
}

export async function validateSandboxWorkspace(
  worktreePath: string,
  slotRoot: string,
): Promise<string[]> {
  await canonicalDirectory(slotRoot);
  await canonicalDirectory(worktreePath);
  const home = homedir();
  if (
    slotRoot === sep ||
    !contains(slotRoot, worktreePath) ||
    contains(worktreePath, home) ||
    ['.ssh', '.aws'].some((name) => contains(join(home, name), worktreePath))
  )
    throw new Error('Sandbox worktree is outside its permitted slot');
  validateMountTarget(worktreePath);
  return linkedGitMounts(worktreePath);
}

function dockerRuntimeArgs(): string[] {
  return [
    '--config',
    '/proc/self/fd',
    '--host',
    `unix:///run/user/${process.getuid?.()}/docker.sock`,
  ];
}

export async function findSandboxRuntime(
  mode: Exclude<RunnerSandboxPolicy['mode'], 'none'>,
  env = process.env,
): Promise<string | undefined> {
  for (const dir of (env.PATH ?? sandboxPath).split(delimiter).filter(isAbsolute)) {
    try {
      const path = await realpath(join(dir, mode));
      await access(path, constants.X_OK);
      if ((await lstat(path)).isFile()) return path;
    } catch {
      // Try the next absolute PATH entry.
    }
  }
  return undefined;
}

export async function probeSandboxRuntime(
  mode: RunnerSandboxPolicy['mode'],
  options: { env?: NodeJS.ProcessEnv; executable?: string } = {},
): Promise<boolean> {
  if (mode === 'none') return true;
  if (process.platform !== 'linux') return false;
  const executable = options.executable ?? (await findSandboxRuntime(mode, options.env));
  if (!executable || !isAbsolute(executable)) return false;
  const limits = { cwd: '/', env: { PATH: sandboxPath }, timeout: 5000, maxBuffer: 65536 };
  try {
    if (mode === 'bwrap') {
      await exec(executable, [...bwrapSystemArgs, '--', '/usr/bin/true'], limits);
      return true;
    }
    const { stdout } = await exec(
      executable,
      [...dockerRuntimeArgs(), 'info', '--format', '{{json .SecurityOptions}}'],
      limits,
    );
    const security: unknown = JSON.parse(stdout);
    return Array.isArray(security) && security.includes('name=rootless');
  } catch {
    return false;
  }
}

const bwrapSystemArgs = [
  '--unshare-all',
  '--die-with-parent',
  '--new-session',
  '--ro-bind',
  '/usr',
  '/usr',
  ...[...systemDirectories.slice(1), ...systemConfiguration].flatMap((path) => [
    '--ro-bind-try',
    path,
    path,
  ]),
  '--proc',
  '/proc',
  '--dev',
  '/dev',
  '--tmpfs',
  '/tmp',
  '--dir',
  sandboxHome,
];

export async function wrapSandboxedCommand(spec: SandboxCommandSpec, policy: RunnerSandboxPolicy) {
  const {
    executable,
    args,
    worktreePath,
    slotRoot,
    runtimeExecutable,
    dockerContainerName,
    egressSocket,
  } = spec;
  const env = scrubRunnerEnv(spec.env ?? {}, policy);
  const spawnOptions = { cwd: worktreePath, env, shell: false as const };
  const filteredEgress = Boolean(policy.egressAllow?.length);
  if (policy.mode === 'none') {
    if (filteredEgress) throw new Error('Hostname egress allowlists require bwrap or docker');
    return { executable, args: [...args], ...spawnOptions };
  }

  const gitMounts = await validateSandboxWorkspace(worktreePath, slotRoot);
  Object.assign(env, {
    HOME: sandboxHome,
    TMPDIR: '/tmp',
    TMP: '/tmp',
    TEMP: '/tmp',
    PATH: sandboxPath,
  });
  if (gitMounts.length) env.GIT_OPTIONAL_LOCKS = '0';
  if (filteredEgress) {
    if (
      !egressSocket ||
      !isAbsolute(egressSocket) ||
      contains(worktreePath, egressSocket) ||
      (await realpath(egressSocket)) !== egressSocket ||
      !(await lstat(egressSocket)).isSocket()
    )
      throw new Error('Hostname egress allowlists require an enforced egress filter');
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
      env[key] = proxyUrl;
      env[key.toLowerCase()] = proxyUrl;
    }
    env.NO_PROXY = '';
    env.no_proxy = '';
  }
  const offline = filteredEgress || policy.restrictNetwork !== false;
  const providerArgs = (command: string) =>
    filteredEgress
      ? ['--input-type=module', '--eval', proxyLauncher, '--', command, ...args]
      : args;
  if (policy.mode === 'bwrap') {
    const mountedExecutable =
      isAbsolute(executable) &&
      !contains(worktreePath, executable) &&
      !systemDirectories.some((path) => contains(path, executable));
    const providerPath = mountedExecutable ? sandboxProvider : executable;
    return {
      executable: runtimeExecutable ?? 'bwrap',
      args: [
        ...bwrapSystemArgs,
        offline ? '--unshare-net' : '--share-net',
        '--bind',
        worktreePath,
        worktreePath,
        ...gitMounts.flatMap((path) => ['--ro-bind', path, path]),
        ...(mountedExecutable ? ['--ro-bind', executable, providerPath] : []),
        ...(filteredEgress
          ? [
              '--ro-bind',
              egressSocket!,
              proxySocket,
              '--ro-bind',
              process.execPath,
              sandboxEgressNode,
            ]
          : []),
        '--chdir',
        worktreePath,
        '--',
        filteredEgress ? sandboxEgressNode : providerPath,
        ...providerArgs(providerPath),
      ],
      ...spawnOptions,
    };
  }

  const { pidsLimit = 256, memoryLimitMb = 2048, dockerImage = 'node:22-bookworm' } = policy;
  if (
    [worktreePath, ...gitMounts].some((path) => path.includes(':')) ||
    (filteredEgress && egressSocket!.includes(':')) ||
    ![pidsLimit, memoryLimitMb].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9./:@_-]*$/.test(dockerImage) ||
    (dockerContainerName !== undefined && !/^postbox-[a-f0-9-]+$/.test(dockerContainerName))
  )
    throw new Error('Invalid Docker sandbox configuration');
  return {
    executable: runtimeExecutable ?? 'docker',
    args: [
      ...dockerRuntimeArgs(),
      'run',
      '--rm',
      '--init',
      '--interactive',
      '--pull=never',
      ...(dockerContainerName ? ['--name', dockerContainerName] : []),
      '--network',
      offline ? 'none' : 'bridge',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit',
      String(pidsLimit),
      '--memory',
      `${memoryLimitMb}m`,
      '--tmpfs',
      '/tmp:exec',
      '--tmpfs',
      sandboxHome,
      '--volume',
      `${worktreePath}:${worktreePath}`,
      ...gitMounts.flatMap((path) => ['--volume', `${path}:${path}:ro`]),
      ...(filteredEgress ? ['--volume', `${egressSocket}:${proxySocket}:ro`] : []),
      '--workdir',
      worktreePath,
      ...Object.keys(env).map((key) => `--env=${key}`),
      '--entrypoint',
      filteredEgress ? '/usr/local/bin/node' : executable,
      dockerImage,
      ...providerArgs(executable),
    ],
    ...spawnOptions,
  };
}
