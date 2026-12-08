#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  findSandboxRuntime,
  openSandboxEgress,
  probeSandboxRuntime,
  scrubRunnerEnv,
  validateSandboxWorkspace,
  wrapSandboxedCommand,
  type RunnerSandboxPolicy,
  type SandboxCommandSpec,
} from '../adapters/runner-sandbox';
import { SharedRunner, type RunnerConfiguration } from '../adapters/shared-runner';
import { redactSecrets } from '../domain/secret-guard';
import { readSharedRunnerConfiguration } from '../mcp/shared-bridge';

const usage =
  'Usage: shared-runner --config <private-config.json> [--coordinator-transport http|mcp] ' +
  '[--sandbox none|bwrap|docker] [--allow-env KEY1,KEY2] [--egress-allow HOST1,HOST2]';

class RunnerStartupError extends Error {}

export function parseSharedRunnerArgs(args: string[]) {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i]!, args[i + 1]];
    if (
      ![
        '--config',
        '--coordinator-transport',
        '--sandbox',
        '--allow-env',
        '--egress-allow',
      ].includes(flag) ||
      !value ||
      value.startsWith('--') ||
      options.has(flag)
    )
      throw new RunnerStartupError(usage);
    options.set(flag, value);
  }
  const configPath = options.get('--config');
  const coordinatorTransport = options.get('--coordinator-transport') ?? 'http';
  const mode = options.get('--sandbox') ?? 'none';
  if (
    !configPath ||
    (coordinatorTransport !== 'http' && coordinatorTransport !== 'mcp') ||
    (mode !== 'none' && mode !== 'bwrap' && mode !== 'docker')
  )
    throw new RunnerStartupError(usage);
  const allowEnv = splitOption(options.get('--allow-env'));
  const egressAllow = splitOption(options.get('--egress-allow')).map((host) => host.toLowerCase());
  if (
    allowEnv.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) ||
    egressAllow.some(
      (host) =>
        !isIP(host) &&
        !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(host),
    )
  )
    throw new RunnerStartupError(usage);
  const sandboxPolicy: RunnerSandboxPolicy = {
    mode,
    allowEnv,
    egressAllow,
    restrictNetwork: mode !== 'none',
  };
  return { configPath, coordinatorTransport, sandboxPolicy };
}

function splitOption(value: string | undefined): string[] {
  return value === undefined ? [] : [...new Set(value.split(',').map((part) => part.trim()))];
}

const launchFlag = '--sandbox-provider';

interface SandboxLaunch {
  command: Pick<SandboxCommandSpec, 'executable' | 'args' | 'runtimeExecutable'>;
  policy: RunnerSandboxPolicy;
  roots: string[];
}

async function prepareProviders(config: RunnerConfiguration, policy: RunnerSandboxPolicy) {
  const roots = config.workspaces.map(({ root }) => root);
  let runtimeExecutable: string | undefined;
  if (policy.mode === 'none' && policy.egressAllow?.length)
    throw new RunnerStartupError('Hostname egress allowlists require bwrap or docker');
  if (policy.mode !== 'none') {
    runtimeExecutable = await findSandboxRuntime(policy.mode);
    for (const root of roots) {
      await validateSandboxWorkspace(root, root);
      if (runtimeExecutable) {
        const path = relative(root, runtimeExecutable);
        if (path !== '..' && !path.startsWith('..' + sep))
          throw new Error('Sandbox runtime must be outside the workspace');
      }
    }
    if (
      !runtimeExecutable ||
      !(await probeSandboxRuntime(policy.mode, { executable: runtimeExecutable }))
    )
      throw new RunnerStartupError(`Requested ${policy.mode} sandbox runtime is unavailable`);
  }
  return Promise.all(
    config.profiles.map(async (original) => {
      const profile = { ...original };
      const profilePolicy = {
        ...policy,
        provider: profile.provider,
        allowEnv: [...profile.allowedEnvKeys, ...(policy.allowEnv ?? [])],
      };
      profile.allowedEnvKeys = Object.keys(
        scrubRunnerEnv(process.env, { ...profilePolicy, includeSystemEnv: policy.mode !== 'none' }),
      );
      if (!runtimeExecutable) return profile;
      if (
        profile.allowedEnvKeys.some((key) =>
          /^(?:LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|TSX_|DOCKER_)/.test(key),
        )
      )
        throw new Error('Sandbox provider environment would affect its host launcher');
      const executable =
        policy.mode === 'bwrap' ? await realpath(profile.executable) : profile.executable;
      if (policy.mode === 'bwrap') {
        await access(executable, constants.X_OK);
        if (!(await stat(executable)).isFile())
          throw new Error('Invalid sandbox provider executable');
      }
      const launch: SandboxLaunch = {
        command: { executable, args: profile.args, runtimeExecutable },
        policy: profilePolicy,
        roots,
      };
      profile.executable = process.execPath;
      const script = fileURLToPath(import.meta.url);
      profile.args = [
        ...(script.endsWith('.ts') ? ['--import', sandboxTypeScriptLoader()] : []),
        script,
        launchFlag,
        JSON.stringify(launch),
      ];
      return profile;
    }),
  );
}

function sandboxTypeScriptLoader(): string {
  // The host-side launcher runs from the granted worktree. Disable tsconfig lookup there.
  const register = `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}; register({ tsconfig: false });`;
  return `data:text/javascript,${encodeURIComponent(register)}`;
}

async function launchSandboxedProvider(launch: SandboxLaunch): Promise<void> {
  const worktreePath = process.cwd();
  if (!launch.roots.includes(worktreePath)) throw new Error('Sandbox worktree was not granted');
  const egress = launch.policy.egressAllow?.length
    ? await openSandboxEgress(launch.policy.egressAllow)
    : undefined;
  try {
    await runSandboxedProvider(launch, worktreePath, egress?.path);
  } finally {
    await egress?.close();
  }
}

async function runSandboxedProvider(
  launch: SandboxLaunch,
  worktreePath: string,
  egressSocket?: string,
) {
  const dockerContainerName =
    launch.policy.mode === 'docker' ? `postbox-${randomUUID()}` : undefined;
  const { executable, args, ...options } = await wrapSandboxedCommand(
    {
      ...launch.command,
      worktreePath,
      slotRoot: worktreePath,
      env: process.env,
      dockerContainerName,
      egressSocket,
    },
    launch.policy,
  );
  const child = spawn(executable, args, { ...options, stdio: 'inherit' });
  function cancel(signal: NodeJS.Signals) {
    child.kill(signal);
    if (dockerContainerName) {
      // Remove the container even if the command inside ignores the forwarded signal.
      const cleanup = spawn(
        executable,
        [...args.slice(0, args.indexOf('run')), 'rm', '--force', dockerContainerName],
        {
          ...options,
          stdio: 'ignore',
        },
      );
      cleanup.on('error', () => {});
      cleanup.unref();
    }
  }
  const terminate = () => cancel('SIGTERM');
  const interrupt = () => cancel('SIGINT');
  process.once('SIGTERM', terminate);
  process.once('SIGINT', interrupt);
  try {
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', interrupt);
  }
}

export function serializeSharedRunnerEvent(event: Readonly<Record<string, unknown>>): string {
  const json = JSON.stringify(event, (_key, value: unknown) =>
    typeof value === 'string' ? redactSecrets(value).redactedText : value,
  );
  return json + '\n';
}

function writeSharedRunnerEvent(event: Readonly<Record<string, unknown>>): void {
  process.stderr.write(serializeSharedRunnerEvent(event));
}

export async function runSharedRunner(args: string[], signal?: AbortSignal): Promise<void> {
  const { configPath: path, coordinatorTransport, sandboxPolicy } = parseSharedRunnerArgs(args);
  const config = await readSharedRunnerConfiguration(path);
  const profiles = await prepareProviders(config, sandboxPolicy);
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;
  let runner: SharedRunner | undefined;
  let bridgePid: number | null = null;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    if (coordinatorTransport === 'mcp') {
      client = new Client({ name: 'postbox-shared-supervisor', version: '0.1.0' });
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          '--import',
          'tsx',
          fileURLToPath(new URL('./shared-mcp.ts', import.meta.url)),
          '--config',
          path,
        ],
        env: { TSX_DISABLE_CACHE: '1' },
        stderr: 'ignore',
      });
      await client.connect(transport);
      bridgePid = transport.pid;
      writeSharedRunnerEvent({
        event: 'coordinator_bridge_started',
        at: new Date().toISOString(),
        pid: bridgePid,
      });
    }
    runner = new SharedRunner(config, {
      ...(client ? { mcpClient: client } : {}),
      onEvent: writeSharedRunnerEvent,
    });
    runner.config.profiles = profiles;
    await runner.run(signal ?? controller.signal);
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await runner?.stop();
    await client?.close();
    await transport?.close();
    if (bridgePid)
      writeSharedRunnerEvent({
        event: 'coordinator_bridge_closed',
        at: new Date().toISOString(),
        pid: bridgePid,
      });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, launch] = process.argv.slice(2);
  const run = async () => {
    if (flag === launchFlag && launch)
      return launchSandboxedProvider(JSON.parse(launch) as SandboxLaunch);
    return runSharedRunner(process.argv.slice(2));
  };
  void run().catch((error: unknown) => {
    process.stderr.write(
      error instanceof RunnerStartupError
        ? `${error.message}\n`
        : 'Shared runner stopped: invalid configuration or supervisor failure\n',
    );
    process.exitCode = 1;
  });
}
