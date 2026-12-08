#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { runGit } from '../adapters/git-guards';
import { BbDriver } from '../adapters/providers/bb';
import { ClaudeCodeDriver } from '../adapters/providers/claude-code';
import { CodexDriver } from '../adapters/providers/codex';
import { findExecutable, record } from '../adapters/providers/runtime';
import { readAvailableMemoryMb } from '../adapters/quota-ram-guard';
import {
  SharedRunner,
  type RunnerConfiguration,
  type RunnerProfile,
  type TurnkeyRunnerOptions,
} from '../adapters/shared-runner';
import { validateWorktreeRemote } from '../adapters/worktree-slots';
import {
  inviteCodeSchema,
  poolInviteContract,
  poolJoinConfigSchema,
  type PoolJoinConfig,
} from '../contracts/runner-pool';
import type { ProviderDriverId } from '../domain/wave1-types';
import { githubLogin, gitToken } from './postbox-auth';
import {
  doctorCliUsageError,
  runDoctorCli,
  runDrainCli,
  type DoctorCliExitCode,
} from './postbox-doctor';
import {
  installSkills,
  lockHome,
  processAlive,
  readLocalJson,
  readPrivate,
  readShippedSkills,
  readSkills,
  writePrivate,
} from './postbox-files';
import { poolHttpUrl, readPoolJson } from './pool-network';

declare const POSTBOX_EMBEDDED_SKILLS: Record<string, string> | undefined;
const factories = {
  'claude-code': (executable?: string) => new ClaudeCodeDriver({ executable }),
  codex: (executable?: string) => new CodexDriver({ executable }),
  bb: (executable?: string) => new BbDriver({ executable }),
};
const providerIds = Object.keys(factories) as ProviderDriverId[];
const USAGE = `Usage
  postbox invite create --repo org/repo [--roles dev,reviewer,qa] [--capabilities tag1,tag2] [--max-slots N] [--coordinator URL]
  postbox join URL --invite CODE [--yes] [--slots N] [--capabilities tag1,tag2]
  postbox up
  postbox status [--json]
  postbox pause
  postbox resume
  postbox preflight
  postbox doctor [--scope sqlite|repo|host|pool] [--repo PATH] [--url URL] [--json]
  postbox doctor repair <reportId> <findingId> --revision N [--repo PATH] [--url URL] [--json]
  postbox drain [--arm | --resume | --status] [--reason TEXT] [--wait [--timeout-ms N]] [--url URL] [--json]
`;

type Context = { home: string; systemHome: string; env: NodeJS.ProcessEnv };
const configPath = ({ home }: Context) => join(home, 'config.json');
const statePath = ({ home }: Context) => join(home, 'daemon.json');
const pausePath = ({ home }: Context) => join(home, 'pause.json');
const authPath = ({ home }: Context) => join(home, 'github-auth.json');

function origin(value: string | undefined): URL {
  if (!value) throw new Error('A coordinator URL is required');
  const url = poolHttpUrl(value);
  if (url.pathname !== '/') throw new Error('Expected a coordinator origin');
  return url;
}

function scopeCredential({ home }: Context, scope: string) {
  if (scope === '.' || scope === '..') throw new Error('Invalid scope identifier');
  return join(home, 'credentials', encodeURIComponent(scope));
}

async function bearer(path: string): Promise<string> {
  const token = (await readPrivate(path)).trim();
  if (!/^\S{1,8192}$/.test(token)) throw new Error('Invalid credential file');
  return token;
}

async function config(context: Context, optional: true): Promise<PoolJoinConfig | undefined>;
async function config(context: Context, optional?: false): Promise<PoolJoinConfig>;
async function config(context: Context, optional = false) {
  const value = await readLocalJson(configPath(context));
  if (value === undefined && optional) return undefined;
  if (!Value.Check(poolJoinConfigSchema, value))
    throw new Error('A valid Postbox config is required. Run postbox join.');
  origin(value.coordinatorUrl);
  return value;
}

async function post<S extends TSchema>(
  coordinator: URL,
  contract: { path: string; outputSchema: S; bodyLimit?: number },
  input: object,
  token?: string,
  signal?: AbortSignal,
): Promise<Static<S>> {
  const timeout = AbortSignal.timeout(15_000);
  const body = JSON.stringify(input);
  if (contract.bodyLimit && Buffer.byteLength(body) > contract.bodyLimit)
    throw new Error('Artifact snapshot exceeds the upload limit');
  const response = await fetch(new URL(contract.path, coordinator), {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const value = await readPoolJson(response);
  if (!response.ok) {
    const code = record(value)?.code;
    throw new Error(
      `Coordinator request rejected (${typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : response.status})`,
    );
  }
  if (!Value.Check(contract.outputSchema, value)) throw new Error('Invalid coordinator response');
  return value;
}

function slots(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!/^\d{1,2}$/.test(value) || Number(value) < 1 || Number(value) > 32)
    throw new Error('Slot count must be between 1 and 32');
  return Number(value);
}

async function detectProviders() {
  const found = await Promise.all(
    providerIds.map(async (id) => [id, await factories[id]().detect()] as const),
  );
  return found.flatMap(([id, executable]) => (executable ? [{ id, executable }] : []));
}

async function inviteCreate(context: Context, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: 'string' },
      roles: { type: 'string' },
      capabilities: { type: 'string' },
      'max-slots': { type: 'string' },
      coordinator: { type: 'string' },
    },
  });
  const coordinator = origin(
    values.coordinator ??
      context.env.POSTBOX_COORDINATOR_URL ??
      (await config(context, true))?.coordinatorUrl,
  );
  const allowedCapabilities =
    values.capabilities !== undefined
      ? [
          ...new Set(
            values.capabilities
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean),
          ),
        ]
      : undefined;
  const request = {
    repoScope: values.repo,
    allowedRoles: (values.roles ?? 'dev,reviewer,qa').split(','),
    ...(allowedCapabilities !== undefined ? { allowedCapabilities } : {}),
    maxSlotsCeiling: slots(values['max-slots'], 1),
  };
  if (!Value.Check(poolInviteContract.create.inputSchema, request))
    throw new Error('A repository in org/repo format and valid roles are required');
  const operatorFile = resolve(
    context.env.POSTBOX_OPERATOR_CREDENTIAL_FILE ?? join(context.home, 'operator-credential'),
  );
  const created = await post(
    coordinator,
    poolInviteContract.create,
    request,
    await bearer(operatorFile),
  );
  const inviteUrl = new URL(`/join/${created.inviteCode}`, coordinator);
  process.stdout.write(
    `curl -fsSL '${inviteUrl.href}' | sh\npostbox join '${coordinator.origin}' --invite '${created.inviteCode}'\n`,
  );
}

async function joinPool(context: Context, args: string[], signal: AbortSignal) {
  // Bind valid dash-prefixed invite codes before parseArgs interprets them as flags.
  const joinArgs = [...args];
  for (let index = 0; index < joinArgs.length && joinArgs[index] !== '--'; index++) {
    const code = joinArgs[index + 1];
    if (
      joinArgs[index] === '--invite' &&
      code?.startsWith('-') &&
      Value.Check(inviteCodeSchema, code)
    )
      joinArgs.splice(index, 2, `--invite=${code}`);
  }
  const { values, positionals } = parseArgs({
    args: joinArgs,
    allowPositionals: true,
    options: {
      invite: { type: 'string' },
      yes: { type: 'boolean' },
      slots: { type: 'string' },
      capabilities: { type: 'string' },
    },
  });
  if (positionals.length !== 1 || !Value.Check(inviteCodeSchema, values.invite))
    throw new Error(
      'Usage: postbox join URL --invite CODE [--yes] [--slots N] [--capabilities tag1,tag2]',
    );
  const requestedCapabilities =
    values.capabilities !== undefined
      ? [
          ...new Set(
            values.capabilities
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean),
          ),
        ]
      : undefined;
  const coordinator = origin(positionals[0]);
  const [providers, ramAvailableMb, git] = await Promise.all([
    detectProviders(),
    readAvailableMemoryMb(),
    findExecutable('git'),
  ]);
  if (!git || !providers.length)
    throw new Error('Install Git and at least one provider CLI (claude, codex, or bb)');
  const recommendation = Math.max(1, Math.min(32, Math.floor(ramAvailableMb / 2048)));
  let maxSlots = slots(values.slots, recommendation);
  process.stdout.write(
    `Providers: ${providers.map(({ id }) => id).join(', ')}. Available RAM: ${ramAvailableMb} MB. Recommended slots: ${recommendation}.\n`,
  );
  if (!values.yes && values.slots === undefined && process.stdin.isTTY) {
    const reader = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const choice = (await reader.question(`Slots [${recommendation}]: `, { signal })).trim();
      if (choice) maxSlots = slots(choice, recommendation);
    } finally {
      reader.close();
    }
  }
  const installer = await fetch(new URL(`/join/${values.invite}`, coordinator), {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  await installer.body?.cancel();
  if (!installer.ok) throw new Error(`Invite is unavailable (${installer.status})`);
  const login = await githubLogin(
    context.env.POSTBOX_GITHUB_CLIENT_ID ?? installer.headers.get('x-postbox-github-client-id'),
    context.env,
    signal,
  );
  const result = await post(
    coordinator,
    poolInviteContract.join,
    {
      inviteCode: values.invite,
      githubToken: login.accessToken,
      hostId: randomUUID(),
      hostLabel:
        hostname()
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .slice(0, 128) || 'Postbox host',
      providers: providers.map(({ id }) => id),
      maxSlots,
      ramAvailableMb,
      ...(requestedCapabilities !== undefined ? { capabilities: requestedCapabilities } : {}),
    },
    undefined,
    signal,
  );
  if (
    origin(result.config.coordinatorUrl).origin !== coordinator.origin ||
    result.config.scopeId !== result.scopeId
  )
    throw new Error('Coordinator returned inconsistent enrollment coordinates');
  await writePrivate(scopeCredential(context, result.scopeId), result.runnerToken + '\n');
  await writePrivate(
    authPath(context),
    JSON.stringify(login.kind === 'gh' ? { kind: login.kind } : login),
  );
  await writePrivate(configPath(context), JSON.stringify(result.config, null, 2) + '\n');
  const skillSource = context.env.POSTBOX_SKILLS_DIR;
  const embedded =
    typeof POSTBOX_EMBEDDED_SKILLS === 'undefined' ? undefined : POSTBOX_EMBEDDED_SKILLS;
  const skills = skillSource
    ? await readSkills(resolve(skillSource))
    : (embedded ?? (await readShippedSkills(fileURLToPath(new URL('../../', import.meta.url)))));
  const copied = await installSkills(context.systemHome, skills);
  process.stdout.write(
    `Joined ${result.config.repoScope} as ${result.githubLogin} with ${result.config.maxSlots} slots. Installed ${copied} skill files. Run postbox up.\n`,
  );
}

async function makeRunner(context: Context, settings: PoolJoinConfig, signal: AbortSignal) {
  const providers = await detectProviders();
  const selected = providers.find(
    ({ id }) =>
      settings.providers.includes(id) &&
      (!context.env.POSTBOX_PROVIDER || context.env.POSTBOX_PROVIDER === id),
  );
  if (!selected) throw new Error('No enrolled provider CLI is available');
  if (!(await findExecutable('git'))) throw new Error('Git is unavailable');
  const coordinator = origin(settings.coordinatorUrl);
  const credentialFile = scopeCredential(context, settings.scopeId);
  const driver = factories[selected.id](selected.executable);
  const defaultRemote = `https://github.com/${settings.repoScope}.git`;
  const remoteUrl = validateWorktreeRemote(context.env.POSTBOX_GIT_REMOTE ?? defaultRemote);
  const profileRoles: Array<RunnerProfile['role']> = [
    ...settings.roles,
    ...(settings.capabilities.includes('qa') ? (['qa'] as const) : []),
  ];
  const runnerConfig: RunnerConfiguration = {
    coordinatorUrl: coordinator.origin,
    credentialFile,
    scopeId: settings.scopeId,
    capabilities: settings.capabilities,
    hostId: settings.hostId,
    agentId: `postbox-${settings.hostId}`,
    profiles: profileRoles.map((role) => ({
      role,
      provider: driver.id,
      transport: 'cli',
      executable: selected.executable,
      args: [],
      allowedEnvKeys: [],
    })),
    workspaces: settings.workspaces.map((workspace, index) => ({
      ...workspace,
      root: join(context.home, 'worktrees', settings.repoScope, `slot-${index + 1}`),
    })),
    maxConcurrent: settings.maxSlots,
    artifactOrigins: settings.artifactOrigins ?? [coordinator.origin],
  };
  await bearer(credentialFile);
  const turnkey: TurnkeyRunnerOptions = {
    driver,
    postboxHome: context.home,
    repoScope: settings.repoScope,
    remoteUrl,
    baseBranch: settings.baseBranch,
    gitAuthentication:
      remoteUrl === defaultRemote ? { remoteUrl, token: gitToken(authPath(context)) } : undefined,
    async publishArtifacts(result, authority) {
      return post(
        coordinator,
        poolInviteContract.artifactUpload,
        {
          ...authority,
          manifest: result.manifest,
          evidence: result.evidence,
          files: [...result.files].map(([path, bytes]) => ({
            path,
            bytes: bytes.toString('base64'),
          })),
        },
        await bearer(credentialFile),
        signal,
      );
    },
  };
  return {
    runner: new SharedRunner(runnerConfig, {
      turnkey,
      onEvent(event) {
        if (event.event === 'charter_rejected')
          process.stderr.write('Run charter could not be verified. Assignment did not start.\n');
      },
    }),
    gitAuthentication: turnkey.gitAuthentication,
  };
}

async function isPaused(context: Context): Promise<boolean> {
  const paused = await readLocalJson(pausePath(context));
  if (paused === undefined || typeof paused === 'boolean') return paused === true;
  throw new Error('Invalid pause state');
}

function printStatus(state: Record<string, unknown>) {
  const phases = Array.isArray(state.slots)
    ? state.slots.map((slot: unknown) => {
        const value = record(slot);
        return record(value?.pulse)?.phase ?? value?.waitReason ?? value?.kind;
      })
    : [];
  const quota = record(state.quota);
  process.stdout.write(
    [
      `Postbox ${state.online ? 'online' : 'offline'}`,
      state.paused ? 'paused' : '',
      state.provider ?? '',
      state.maxSlots === undefined ? '' : `slots ${state.busySlots ?? 0}/${state.maxSlots}`,
      state.ramAvailableMb === undefined ? '' : `RAM ${state.ramAvailableMb} MB`,
      quota ? `${quota.state} until ${quota.resetsAt}` : '',
      state.waitReason && state.waitReason !== 'none' ? state.waitReason : '',
      phases.length ? phases.join(', ') : '',
    ]
      .filter(Boolean)
      .join(' · ') + '\n',
  );
}

async function status(context: Context, json: boolean) {
  const configValue = await config(context, true);
  const saved = record(await readLocalJson(statePath(context)));
  const online = saved?.online === true && typeof saved.pid === 'number' && processAlive(saved.pid);
  const state = {
    ...(online ? saved : { maxSlots: configValue?.maxSlots, busySlots: 0 }),
    online,
    paused: await isPaused(context),
    ramAvailableMb: await readAvailableMemoryMb(),
  };
  if (json) process.stdout.write(JSON.stringify(state) + '\n');
  else printStatus(state);
}

async function up(context: Context, controller: AbortController) {
  let runner: SharedRunner | undefined;
  const stop = () => void runner?.stop().catch(() => {});
  controller.signal.addEventListener('abort', stop, { once: true });
  try {
    const settings = await config(context);
    ({ runner } = await makeRunner(context, settings, controller.signal));
    if (controller.signal.aborted) return;
    let displayed = '';
    let started = false;
    while (!controller.signal.aborted) {
      const paused = await isPaused(context);
      runner.setPaused(paused);
      try {
        await runner.step();
        started ||= runner.contributorStatus().registered;
      } catch (error) {
        if (!started && !controller.signal.aborted) throw error;
      }
      if (controller.signal.aborted) break;
      const summary = runner.contributorStatus();
      const current = {
        ...summary,
        online: summary.registered,
        pid: process.pid,
        paused,
        ramAvailableMb: await readAvailableMemoryMb(),
      };
      await writePrivate(statePath(context), JSON.stringify(current));
      const key = JSON.stringify([
        current.online,
        paused,
        current.busySlots,
        current.quota,
        current.waitReason,
        current.slots.map(({ pulse, kind, waitReason }) => [pulse?.phase, kind, waitReason]),
      ]);
      if (key !== displayed) {
        printStatus(current);
        displayed = key;
      }
      await delay(1_000, undefined, { signal: controller.signal }).catch(() => {});
    }
  } finally {
    controller.signal.removeEventListener('abort', stop);
    await runner?.stop();
    if (runner) await writePrivate(statePath(context), JSON.stringify({ online: false }));
  }
}

async function preflight(context: Context, signal: AbortSignal) {
  const settings = await config(context);
  const { gitAuthentication } = await makeRunner(context, settings, signal);
  await runGit(context.home, ['--version']);
  if (gitAuthentication) await gitAuthentication.token();
  const available = await detectProviders();
  process.stdout.write(
    `Git ready. Configuration and credentials ready. Providers: ${available.map(({ id }) => id).join(', ')}. Available RAM: ${await readAvailableMemoryMb()} MB.\n`,
  );
}

export async function runPostbox(
  args: string[],
  env = process.env,
): Promise<void | DoctorCliExitCode> {
  const [command, ...rest] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    process.stdout.write(USAGE);
    return;
  }
  const systemHome = homedir();
  const home = resolve(env.POSTBOX_HOME ?? join(systemHome, '.postbox'));
  const protectedDirectories = [join(systemHome, '.ssh'), join(systemHome, '.aws')];
  if (
    !isAbsolute(systemHome) ||
    home === resolve(systemHome) ||
    home === resolve('/') ||
    protectedDirectories.some((path) => home === path || home.startsWith(path + sep))
  ) {
    const message = 'Use a dedicated Postbox home directory';
    if (command === 'doctor' || command === 'drain') return doctorCliUsageError(message);
    throw new Error(message);
  }
  const context = { home, systemHome, env };
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    if (command === 'invite' && rest[0] === 'create') await inviteCreate(context, rest.slice(1));
    else if (command === 'join' || (command === 'up' && !rest.length)) {
      const release = await lockHome(home);
      try {
        if (command === 'join') await joinPool(context, rest, controller.signal);
        else await up(context, controller);
      } finally {
        await release();
      }
    } else if (
      command === 'status' &&
      (rest.length === 0 || (rest.length === 1 && rest[0] === '--json'))
    )
      await status(context, rest[0] === '--json');
    else if (command === 'doctor') return await runDoctorCli(rest, context, controller.signal);
    else if (command === 'drain') return await runDrainCli(rest, context, controller.signal);
    else if (rest.length) throw new Error(USAGE);
    else if (command === 'preflight') await preflight(context, controller.signal);
    else if (command === 'pause' || command === 'resume') {
      await config(context);
      await writePrivate(pausePath(context), JSON.stringify(command === 'pause'));
      process.stdout.write(command === 'pause' ? 'Postbox paused.\n' : 'Postbox resumed.\n');
    } else throw new Error(USAGE);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}

if (
  (import.meta as ImportMeta & { main?: boolean }).main ||
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
) {
  void runPostbox(process.argv.slice(2))
    .then((code) => {
      if (code !== undefined) process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Postbox failed';
      process.stderr.write(
        `postbox: ${message.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')}\n`,
      );
      process.exitCode = 1;
    });
}
