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
import {
  ClaudexorDriver,
  claudexorTargetsFromRoles,
  parseTarget,
} from '../adapters/providers/claudexor';
import { CodexDriver } from '../adapters/providers/codex';
import {
  GatewayClaudeDriver,
  type GatewayClaudeDriverOptions,
} from '../adapters/providers/gateway-claude';
import { findExecutable, record } from '../adapters/providers/runtime';
import type { ProviderDriver, ProviderTurnRole } from '../adapters/providers/types';
import { readAvailableMemoryMb } from '../adapters/quota-ram-guard';
import {
  SharedRunner,
  type RunnerConfiguration,
  type RunnerProfile,
  type TurnkeyRunnerOptions,
} from '../adapters/shared-runner';
import { validateWorktreeRemote } from '../adapters/worktree-slots';
import { credentialPlaneContract, claudexorPinSchema } from '../contracts/credential-plane';
import {
  inviteCodeSchema,
  poolInviteContract,
  poolJoinConfigSchema,
  type PoolJoinConfig,
} from '../contracts/runner-pool';
import { conforms } from '../contracts/validation';
import {
  isClaudexorHarness,
  type ClaudexorHarness,
  type ClaudexorRuntimePin,
} from '../domain/credential-plane';
import type { ProviderDriverId } from '../domain/wave1-types';
import { githubLogin, gitToken } from './postbox-auth';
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
import { ClaudexorManager, type ClaudexorRuntimeOptions } from '../services/claudexor-manager';
import { runFactoryMcp } from './factory-mcp';

declare const POSTBOX_EMBEDDED_SKILLS: Record<string, string> | undefined;
/** The local provider CLIs; the credential-plane drivers are configured by `runnerDrivers`. */
const factories = {
  'claude-code': (executable?: string) => new ClaudeCodeDriver({ executable }),
  codex: (executable?: string) => new CodexDriver({ executable }),
  bb: (executable?: string) => new BbDriver({ executable }),
};
const providerIds = [...Object.keys(factories), 'claudexor', 'glm', 'kimi'] as ProviderDriverId[];
const USAGE = `Usage
  postbox invite create --repo org/repo [--roles dev,reviewer,qa] [--capabilities tag1,tag2] [--max-slots N] [--coordinator URL]
  postbox join URL --invite CODE [--yes] [--slots N] [--capabilities tag1,tag2]
  postbox key add --provider glm|kimi [--label ...] [--daily-budget-usd N] [--rpm-cap N] [--coordinator URL]
  postbox up
  postbox status [--json]
  postbox pause
  postbox resume
  postbox preflight
  postbox factory-mcp --coordinator URL --credential-file PATH [--print-config]
`;

type Context = { home: string; systemHome: string; env: NodeJS.ProcessEnv };
/** The streams a command reads and writes; the process ones unless a test injects them. */
interface CliIo {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WritableStream;
}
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
  headers: Record<string, string> = {},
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
      ...headers,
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

type DriverBuild = (id: ProviderDriverId, executable?: string) => ProviderDriver;

interface RunnerGateway {
  /** The coordinator this runner is enrolled with (or joining); its gateway serves `glm`/`kimi`. */
  coordinator: URL;
  /** Reads the scoped runner bearer token: the only credential a gateway turn ever carries. */
  token: GatewayClaudeDriverOptions['runnerToken'];
}

/** The scoped runner token of an enrolled home; a home that has not joined yet has none. */
async function enrolledToken(context: Context): Promise<string | null> {
  const settings = await config(context, true);
  return settings ? bearer(scopeCredential(context, settings.scopeId)) : null;
}

/** Roles a runner serves; the keys of `POSTBOX_CLAUDEXOR_TARGETS`. */
const TURN_ROLES: ReadonlySet<string> = new Set(['planner', 'worker', 'reviewer', 'qa']);

/**
 * Claudexor as this host declares it (spec 055 US3 acceptance 1, FR-005,
 * FR-006). Managed mode: `POSTBOX_CLAUDEXOR_PIN` (`{ version, buildSha,
 * sha256 }`) names the exact reviewed release closure and
 * `POSTBOX_CLAUDEXOR_RUNTIME` the `claudexor-runtime-<version>.tar.gz` (or an
 * extracted `claudexord.bundle.cjs`) whose SHA-256 must match it. This runner
 * then launches `claudexord` under a private 0700 `CLAUDEXOR_CONFIG_DIR` in
 * the Postbox home, probes `/v2/handshake` before advertising `claudexor`,
 * restarts it with bounded backoff, and stops it on exit. Attach mode:
 * `POSTBOX_CLAUDEXOR_URL` drives a daemon started elsewhere (a specialist
 * host, a test). Never both. A configured daemon also needs a usable target for
 * every turn, because SharedRunner supplies neither a harness nor a model:
 * `POSTBOX_CLAUDEXOR_HARNESS` (`claude | codex | agy`) or a `harness/model`
 * `POSTBOX_CLAUDEXOR_MODEL`, optionally refined per role through
 * `POSTBOX_CLAUDEXOR_TARGETS` (JSON role -> `harness/model`). An incomplete
 * configuration is refused before anything is enrolled or advertised; an
 * absent one simply never advertises `claudexor`.
 */
export interface ClaudexorRuntime {
  /** Attach mode: the daemon's loopback origin. */
  daemonUrl?: string;
  /** Managed mode: the daemon this command owns, stopped through `stopAll()`. */
  manager?: ClaudexorManager;
  harness?: ClaudexorHarness;
  model?: string;
  targets?: Partial<Record<ProviderTurnRole, string>>;
}

/** `POSTBOX_CLAUDEXOR_TARGETS`: `{"reviewer":"agy/gemini-3-pro"}`, every key a runner role. */
function roleTargets(
  text: string | undefined,
  harness: ClaudexorHarness | undefined,
): Partial<Record<ProviderTurnRole, string>> | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('POSTBOX_CLAUDEXOR_TARGETS must be a JSON object of role -> harness/model');
  }
  const entries = record(value);
  if (!entries)
    throw new Error('POSTBOX_CLAUDEXOR_TARGETS must be a JSON object of role -> harness/model');
  const roles: Array<{ key: string; provider: string; model: string }> = [];
  for (const [key, model] of Object.entries(entries)) {
    if (!TURN_ROLES.has(key))
      throw new Error(`POSTBOX_CLAUDEXOR_TARGETS: ${key} is not a runner role`);
    if (typeof model !== 'string' || model === '')
      throw new Error(`POSTBOX_CLAUDEXOR_TARGETS: ${key} needs a harness/model string`);
    roles.push({ key, provider: 'claudexor', model });
  }
  try {
    return claudexorTargetsFromRoles(roles, harness);
  } catch (error) {
    throw new Error(
      `POSTBOX_CLAUDEXOR_TARGETS: ${error instanceof Error ? error.message : 'invalid target'}`,
    );
  }
}

/**
 * The managed runtime for this home: the pin is validated against the strict
 * contract and the closure verified against it right here, so an unverified or
 * mismatched runtime is refused loudly before anything is enrolled or advertised.
 */
function managedManager(context: Context, pinText: string, runtimePath: string): ClaudexorManager {
  let pin: unknown;
  try {
    pin = JSON.parse(pinText);
  } catch {
    // Reported by the contract check below.
  }
  if (!conforms(claudexorPinSchema, pin))
    throw new Error('POSTBOX_CLAUDEXOR_PIN must be the JSON pin { version, buildSha, sha256 }');
  if (!isAbsolute(runtimePath))
    throw new Error('POSTBOX_CLAUDEXOR_RUNTIME must be an absolute path');
  const portText = context.env.POSTBOX_CLAUDEXOR_PORT;
  const port = portText === undefined ? undefined : Number(portText);
  if (portText !== undefined && !/^\d{1,5}$/.test(portText))
    throw new Error('POSTBOX_CLAUDEXOR_PORT must be a port number');
  const node = context.env.POSTBOX_CLAUDEXOR_NODE;
  if (node !== undefined && !isAbsolute(node))
    throw new Error('POSTBOX_CLAUDEXOR_NODE must be an absolute path');
  const home = join(context.home, 'claudexor');
  const pinned = pin as ClaudexorRuntimePin;
  const runtime: ClaudexorRuntimeOptions = /\.t(?:ar\.)?gz$/.test(runtimePath)
    ? { pin: pinned, archivePath: runtimePath, runtimeDir: join(home, 'runtime') }
    : { pin: pinned, bundlePath: runtimePath };
  const manager = new ClaudexorManager({
    hosts: [
      {
        hostId: 'local',
        mode: 'spawn',
        configDir: join(home, 'config'),
        ...(portText === undefined ? {} : { port }),
        runtime,
        ...(node === undefined ? {} : { nodeExecutable: node }),
      },
    ],
    warn: (event, message) =>
      process.stderr.write(`claudexor: ${message} ${JSON.stringify(event)}\n`),
  });
  manager.installRuntime();
  return manager;
}

/** Resolve this host's Claudexor configuration; `undefined` when none is declared. */
export function claudexorConfig(context: Context): ClaudexorRuntime | undefined {
  const env = context.env;
  const harness = env.POSTBOX_CLAUDEXOR_HARNESS;
  if (harness !== undefined && !isClaudexorHarness(harness))
    throw new Error('POSTBOX_CLAUDEXOR_HARNESS must be claude, codex, or agy');
  const model = env.POSTBOX_CLAUDEXOR_MODEL;
  const targets = roleTargets(env.POSTBOX_CLAUDEXOR_TARGETS, harness);
  const daemonUrl = env.POSTBOX_CLAUDEXOR_URL;
  const pinText = env.POSTBOX_CLAUDEXOR_PIN;
  const runtimePath = env.POSTBOX_CLAUDEXOR_RUNTIME;
  if ((pinText === undefined) !== (runtimePath === undefined))
    throw new Error('POSTBOX_CLAUDEXOR_PIN and POSTBOX_CLAUDEXOR_RUNTIME go together');
  if (daemonUrl !== undefined && pinText !== undefined)
    throw new Error(
      'Configure either POSTBOX_CLAUDEXOR_URL or the managed claudexor runtime, not both',
    );
  if (daemonUrl === undefined && pinText === undefined) return undefined;
  // Without a `harness/model`, the default harness is required; a prefixed model is validated by parseTarget.
  if (!(model !== undefined && model.includes('/')) && !isClaudexorHarness(harness))
    throw new Error(
      'claudexor needs POSTBOX_CLAUDEXOR_HARNESS (claude, codex, or agy) or a harness/model POSTBOX_CLAUDEXOR_MODEL',
    );
  parseTarget(model, harness);
  const targeting = {
    ...(harness === undefined ? {} : { harness }),
    ...(model === undefined ? {} : { model }),
    ...(targets === undefined ? {} : { targets }),
  };
  if (daemonUrl !== undefined) return { daemonUrl, ...targeting };
  if (pinText === undefined || runtimePath === undefined) return undefined;
  return { manager: managedManager(context, pinText, runtimePath), ...targeting };
}

/**
 * Open this host's Claudexor runtime for one detection and always stop again a
 * daemon it started, so nothing is left running on the port.
 */
async function withClaudexor<T>(
  context: Context,
  run: (claudexor: ClaudexorRuntime | undefined, build: DriverBuild) => Promise<T>,
  gateway?: RunnerGateway,
): Promise<T> {
  const claudexor = claudexorConfig(context);
  try {
    return await run(claudexor, runnerDrivers(context, gateway, claudexor));
  } finally {
    await claudexor?.manager?.stopAll();
  }
}

/**
 * Build every provider driver with the configuration this host has (spec 055).
 * `glm` and `kimi` run the local `claude` CLI pointed at
 * `<coordinator>/v1/llm/<provider>` with the scoped runner token;
 * `claudexor` drives the daemon this host declared (see `claudexorConfig`).
 * An unconfigured driver never advertises a slot, and no upstream API key is
 * ever read from the environment: keys stay inside the coordinator vault.
 */
export function runnerDrivers(
  context: Context,
  gateway?: RunnerGateway,
  claudexor?: ClaudexorRuntime,
): DriverBuild {
  const gatewayBaseUrl = context.env.POSTBOX_GATEWAY_URL ?? gateway?.coordinator.origin;
  return (id, executable) => {
    switch (id) {
      case 'glm':
      case 'kimi':
        return new GatewayClaudeDriver({
          provider: id,
          executable,
          ...(gatewayBaseUrl === undefined ? {} : { gatewayBaseUrl }),
          ...(gateway ? { runnerToken: gateway.token } : {}),
        });
      case 'claudexor':
        if (!claudexor) return new ClaudexorDriver();
        return new ClaudexorDriver({
          ...(claudexor.manager
            ? { manager: claudexor.manager }
            : claudexor.daemonUrl === undefined
              ? {}
              : { daemonUrl: claudexor.daemonUrl }),
          ...(claudexor.harness === undefined ? {} : { harness: claudexor.harness }),
          ...(claudexor.model === undefined ? {} : { model: claudexor.model }),
          ...(claudexor.targets === undefined ? {} : { targets: claudexor.targets }),
        });
      default:
        return factories[id](executable);
    }
  };
}

async function detectProviders(build: DriverBuild, claudexor?: ClaudexorRuntime) {
  const found = await Promise.all(
    providerIds.map(async (id) => [id, await build(id).detect()] as const),
  );
  const detected = found.flatMap(([id, executable]) => (executable ? [{ id, executable }] : []));
  // A managed daemon that did not come up is reported with its reason, never silently absent.
  if (claudexor?.manager && !detected.some(({ id }) => id === 'claudexor')) {
    const { lastError } = claudexor.manager.hostStatus();
    process.stderr.write(
      `claudexor is unavailable: ${lastError ?? 'the daemon did not answer its handshake'}\n`,
    );
  }
  return detected;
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
  // The gateway drivers detect against the coordinator being joined; their token
  // reader only resolves once this home is enrolled, so nothing is read here.
  // A managed claudexord started for the detection is stopped again afterwards.
  const [providers, ramAvailableMb, git] = await Promise.all([
    withClaudexor(context, (claudexor, build) => detectProviders(build, claudexor), {
      coordinator,
      token: () => enrolledToken(context),
    }),
    readAvailableMemoryMb(),
    findExecutable('git'),
  ]);
  if (!git || !providers.length)
    throw new Error(
      'Install Git and at least one provider CLI (claude, codex, or bb), or configure claudexor (POSTBOX_CLAUDEXOR_URL, or POSTBOX_CLAUDEXOR_PIN with POSTBOX_CLAUDEXOR_RUNTIME)',
    );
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

/** A built runner, plus the claudexord it may own: the caller stops that daemon on exit. */
interface BuiltRunner {
  runner: SharedRunner;
  gitAuthentication: TurnkeyRunnerOptions['gitAuthentication'];
  /** Every provider this host could run, as detected for this runner. */
  providers: Array<{ id: ProviderDriverId; executable: string }>;
  claudexor?: ClaudexorRuntime;
}

/**
 * Build the runner for an enrolled home. Whatever goes wrong, a managed
 * claudexord started on the way is stopped again: only a returned runner owns it.
 */
async function makeRunner(
  context: Context,
  settings: PoolJoinConfig,
  signal: AbortSignal,
): Promise<BuiltRunner> {
  const claudexor = claudexorConfig(context);
  try {
    return await assembleRunner(context, settings, signal, claudexor);
  } catch (error) {
    await claudexor?.manager?.stopAll();
    throw error;
  }
}

async function assembleRunner(
  context: Context,
  settings: PoolJoinConfig,
  signal: AbortSignal,
  claudexor: ClaudexorRuntime | undefined,
): Promise<BuiltRunner> {
  const coordinator = origin(settings.coordinatorUrl);
  const credentialFile = scopeCredential(context, settings.scopeId);
  const gateway = { coordinator, token: () => bearer(credentialFile) };
  const build = runnerDrivers(context, gateway, claudexor);
  const providers = await detectProviders(build, claudexor);
  const selected = providers.find(
    ({ id }) =>
      settings.providers.includes(id) &&
      (!context.env.POSTBOX_PROVIDER || context.env.POSTBOX_PROVIDER === id),
  );
  if (!selected) throw new Error('No enrolled provider is available');
  if (!(await findExecutable('git'))) throw new Error('Git is unavailable');
  const driver = build(selected.id, selected.executable);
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
      // `claudexor` runs in-process against its daemon: the runner config still
      // names an interpreter, but no child is ever launched for it.
      executable: driver.id === 'claudexor' ? process.execPath : selected.executable,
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
    providers,
    claudexor,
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
  // A managed claudexord lives exactly as long as this runner.
  let claudexor: ClaudexorRuntime | undefined;
  const stop = () => void runner?.stop().catch(() => {});
  controller.signal.addEventListener('abort', stop, { once: true });
  try {
    const settings = await config(context);
    ({ runner, claudexor } = await makeRunner(context, settings, controller.signal));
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
    await claudexor?.manager?.stopAll();
    if (runner) await writePrivate(statePath(context), JSON.stringify({ online: false }));
  }
}

async function preflight(context: Context, signal: AbortSignal, io: CliIo) {
  const settings = await config(context);
  const { gitAuthentication, providers, claudexor } = await makeRunner(context, settings, signal);
  try {
    await runGit(context.home, ['--version']);
    if (gitAuthentication) await gitAuthentication.token();
  } finally {
    // Only the report was wanted: a daemon started for it is stopped again.
    await claudexor?.manager?.stopAll();
  }
  // Report the drivers this host can actually run, gateway and daemon included.
  io.stdout.write(
    `Git ready. Configuration and credentials ready. Providers: ${providers.map(({ id }) => id).join(', ')}. Available RAM: ${await readAvailableMemoryMb()} MB.\n`,
  );
}

/**
 * `postbox key add` (055 US1): read the upstream API key from stdin (never an
 * argument, never echoed) and hand it to the coordinator Portal, which encrypts
 * and stores it. The CLI keeps nothing and prints only the metadata record the
 * coordinator returns. The call is a Portal mutation like any other: it carries
 * the signed Portal session cookie and that session's CSRF token, read from the
 * private session file the Portal login leaves in the Postbox home.
 */
async function keyAdd(context: Context, args: string[], io: CliIo) {
  const usage =
    'Usage: postbox key add --provider glm|kimi [--label ...] [--daily-budget-usd N] [--rpm-cap N] [--coordinator URL]';
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: 'string' },
      label: { type: 'string' },
      'daily-budget-usd': { type: 'string' },
      'rpm-cap': { type: 'string' },
      coordinator: { type: 'string' },
    },
  });
  if (values.provider !== 'glm' && values.provider !== 'kimi') throw new Error(usage);
  const coordinator = origin(
    values.coordinator ??
      context.env.POSTBOX_COORDINATOR_URL ??
      (await config(context, true))?.coordinatorUrl,
  );
  // The Portal session is checked before anything is typed: without it the key
  // could never be handed over, so the teammate is not asked for it.
  const session = await portalSession(
    resolve(context.env.POSTBOX_PORTAL_SESSION_FILE ?? join(context.home, 'portal-session.json')),
    coordinator,
  );
  const request = {
    provider: values.provider,
    apiKey: await readSecret(io, 'API key: '),
    ...(values.label === undefined ? {} : { label: values.label }),
    ...(values['daily-budget-usd'] === undefined
      ? {}
      : { dailyBudgetUsd: Number(values['daily-budget-usd']) }),
    ...(values['rpm-cap'] === undefined ? {} : { rpmCap: Number(values['rpm-cap']) }),
  };
  if (!Value.Check(credentialPlaneContract.addKey.inputSchema, request))
    throw new Error(`${usage}\nAn API key and valid caps are required`);
  const created = await post(
    coordinator,
    credentialPlaneContract.addKey,
    request,
    undefined,
    undefined,
    session,
  );
  io.stdout.write(
    `Added ${created.provider} key ${created.fingerprint} (${created.keyId}) for ${created.ownerGithubLogin}. Status: ${created.status}.\n`,
  );
}

/**
 * The Portal session of the signed-in teammate, as the 054 guard requires on a
 * mutation: the raw `cookie` header value of the signed session cookie and its
 * `csrf` token. The file is owner-private (0600) like every credential here.
 */
async function portalSession(path: string, coordinator: URL): Promise<Record<string, string>> {
  const notSignedIn =
    'A Portal session is required: sign in to the Factory Portal from this host first';
  let raw: string;
  try {
    raw = await readPrivate(path);
  } catch (error) {
    // Absent is simply not signed in; anything else (not 0600, a symlink) stays loud.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(notSignedIn);
    throw error;
  }
  let session: ReturnType<typeof record>;
  try {
    session = record(JSON.parse(raw));
  } catch {
    // Not JSON is not a session either.
    session = undefined;
  }
  const header = (value: unknown): value is string =>
    typeof value === 'string' && /^\S{1,8192}$/.test(value);
  const cookie = session?.cookie;
  const csrf = session?.csrf;
  if (!header(cookie) || !header(csrf)) throw new Error(notSignedIn);
  return {
    cookie,
    'x-csrf-token': csrf,
    origin: coordinator.origin,
  };
}

/**
 * Read one secret from stdin: the whole stream when piped, a hidden line on a
 * terminal. It is never an argument (shell history, process list) and is never
 * echoed (terminal raw mode, no output of what was read).
 */
async function readSecret(io: CliIo, prompt: string): Promise<string> {
  if (!io.stdin.isTTY) {
    io.stdin.setEncoding('utf8');
    let input = '';
    for await (const chunk of io.stdin) input += chunk as string;
    return input.trim();
  }
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = io;
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdout.write(prompt);
    let line = '';
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      stdin.removeListener('data', onData);
      stdin.removeListener('error', onError);
      stdin.pause();
      stdin.setRawMode(false);
      stdout.write('\n');
      if (error) reject(error);
      else resolve(line.trim());
    };
    const onError = (error: Error) => finish(error);
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') return finish();
        if (char === '\u0003') return finish(new Error('Cancelled'));
        if (char === '\u007f' || char === '\b') line = line.slice(0, -1);
        else if (char >= ' ') line += char;
      }
      if (line.length > 8192) finish(new Error('Input is too long'));
    };
    stdin.on('data', onData);
    stdin.on('error', onError);
  });
}

export async function runPostbox(
  args: string[],
  env = process.env,
  io: CliIo = { stdin: process.stdin, stdout: process.stdout },
): Promise<void> {
  const [command, ...rest] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    process.stdout.write(USAGE);
    return;
  }
  // The operator bridge talks to a remote coordinator and needs no local runner home.
  if (command === 'factory-mcp') return runFactoryMcp(rest);
  const systemHome = homedir();
  const home = resolve(env.POSTBOX_HOME ?? join(systemHome, '.postbox'));
  const protectedDirectories = [join(systemHome, '.ssh'), join(systemHome, '.aws')];
  if (
    !isAbsolute(systemHome) ||
    home === resolve(systemHome) ||
    home === resolve('/') ||
    protectedDirectories.some((path) => home === path || home.startsWith(path + sep))
  )
    throw new Error('Use a dedicated Postbox home directory');
  const context = { home, systemHome, env };
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    if (command === 'invite' && rest[0] === 'create') await inviteCreate(context, rest.slice(1));
    else if (command === 'key' && rest[0] === 'add') await keyAdd(context, rest.slice(1), io);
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
    else if (rest.length) throw new Error(USAGE);
    else if (command === 'preflight') await preflight(context, controller.signal, io);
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
  void runPostbox(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Postbox failed';
    process.stderr.write(
      `postbox: ${message.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')}\n`,
    );
    process.exitCode = 1;
  });
}
