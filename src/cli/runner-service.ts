/**
 * `postbox service install|status|uninstall` — turnkey always-on runner daemons.
 *
 * Renders the Linux systemd user unit or macOS launchd LaunchAgent that runs
 * `postbox up` for one enrolled Postbox home, writes it with the repository's
 * file hygiene (lstat checks, canonical parents, atomic 0600 rename) and
 * optionally enables or starts it through the platform service manager.
 *
 * Templates embed zero credentials: the coordinator URL is reduced to its
 * origin and runner tokens stay in `<POSTBOX_HOME>/credentials/<scope>`.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { lstat, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { record } from '../adapters/providers/runtime';
import { directory, missing, processAlive, readLocalJson } from './postbox-files';

const platforms = ['linux', 'darwin'] as const;
const actions = ['install', 'status', 'uninstall'] as const;
export type RunnerServicePlatform = (typeof platforms)[number];
export type RunnerServiceAction = (typeof actions)[number];

/** Everything a unit or plist interpolates. None of it is a credential. */
export interface RunnerServiceTemplateOptions {
  /** Dedicated Postbox home exported as POSTBOX_HOME. */
  postboxHome: string;
  /** Enrolled scope identifier; only its sanitized slug reaches the template. */
  scopeId: string;
  /** Coordinator URL from the enrolled config. Only the origin is preserved. */
  coordinatorUrl?: string;
  /** User home directory (defaults to os.homedir()); the plist exports it as HOME. */
  homeDir?: string;
  /** Full argv that launches `postbox up`. Defaults to the running CLI. */
  argv?: string[];
  /** PATH exported to the daemon. Defaults to the current PATH plus platform defaults. */
  path?: string;
}

export interface RunnerServiceCommand {
  action: RunnerServiceAction;
  platform?: RunnerServicePlatform;
  outputDir?: string;
  home?: string;
  scope?: string;
  dryRun: boolean;
  start: boolean;
  json: boolean;
}

export interface RunnerServiceContext {
  home: string;
  systemHome: string;
  env: NodeJS.ProcessEnv;
}

/** Runs a service-manager command without a shell. Injectable for tests. */
export type ServiceExecutor = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface RunnerServiceIo {
  stdout: Writable;
  stderr: Writable;
  exec?: ServiceExecutor;
}

export const RUNNER_SERVICE_USAGE =
  'Usage: postbox service install|status|uninstall [--platform linux|darwin] ' +
  '[--output-dir DIR] [--home DIR] [--scope ID] [--dry-run] [--start] [--json]';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const SLUG_MAX_LENGTH = 64;

/** Filesystem- and service-safe identifier derived from a scope, or `default`. */
export function sanitizeScopeSlug(scopeId: string): string {
  const slug = scopeId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/[-._]+$/, '');
  return slug || 'default';
}

/** Keeps only the origin of an http(s) URL; userinfo, query, hash never survive. */
export function sanitizeCoordinatorUrl(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  return url.origin;
}

export function runnerServiceName(slug: string, platform: RunnerServicePlatform): string {
  return platform === 'linux' ? `postbox-runner-${slug}` : `app.postbox.runner.${slug}`;
}

export function runnerServiceFileName(slug: string, platform: RunnerServicePlatform): string {
  return `${runnerServiceName(slug, platform)}.${platform === 'linux' ? 'service' : 'plist'}`;
}

/** Default service file location for the platform under the user's home. */
export function runnerServiceFile(
  slug: string,
  platform: RunnerServicePlatform,
  homeDir: string = homedir(),
): string {
  return platform === 'linux'
    ? join(homeDir, '.config', 'systemd', 'user', runnerServiceFileName(slug, platform))
    : join(homeDir, 'Library', 'LaunchAgents', runnerServiceFileName(slug, platform));
}

/** Log files under `<postboxHome>/logs/`. */
export function runnerLogFiles(
  slug: string,
  platform: RunnerServicePlatform,
  postboxHome: string,
): { out: string; err: string } {
  return platform === 'linux'
    ? {
        out: join(postboxHome, 'logs', `runner-${slug}.log`),
        err: join(postboxHome, 'logs', `runner-${slug}.err.log`),
      }
    : {
        out: join(postboxHome, 'logs', `runner-${slug}.out.log`),
        err: join(postboxHome, 'logs', `runner-${slug}.err.log`),
      };
}

const TOOLCHAIN_PATH: Record<RunnerServicePlatform, string[]> = {
  darwin: [
    '/Applications/Xcode.app/Contents/Developer/usr/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ],
  linux: ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'],
};

/**
 * PATH exported to the daemon: the installing user's PATH (service managers
 * start with a minimal one) followed by the platform toolchain defaults.
 */
export function daemonPath(
  platform: RunnerServicePlatform,
  current: string | undefined = process.env.PATH,
): string {
  const inherited = platform === process.platform ? (current ?? '') : '';
  const entries = inherited
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set([...entries, ...TOOLCHAIN_PATH[platform]])].join(':');
}

const SOURCE_ENTRY = 'postbox.ts';

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function tsxLoader(): string {
  try {
    return import.meta.resolve('tsx');
  } catch {
    return 'tsx';
  }
}

function packageRoot(start: string): string {
  let dir = start;
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

function sourceEntry(): string | undefined {
  if (!import.meta.url.startsWith('file:')) return undefined;
  const candidate = fileURLToPath(new URL(`./${SOURCE_ENTRY}`, import.meta.url));
  return isFile(candidate) ? candidate : undefined;
}

/**
 * Argv that launches `postbox up` for the CLI currently running: the compiled
 * binary, the bundled client, or the TypeScript source through tsx.
 */
export function runnerLaunchArgv(): string[] {
  const executable = process.execPath;
  const entry = process.argv[1];
  if (entry && isFile(entry) && /postbox/i.test(basename(realpathSync(entry)))) {
    const script = realpathSync(entry);
    if (script === realpathSync(executable)) return [executable, 'up'];
    return /\.(?:ts|tsx|mts|cts)$/.test(script)
      ? [executable, '--import', tsxLoader(), script, 'up']
      : [executable, script, 'up'];
  }
  const sibling = sourceEntry();
  return sibling ? [executable, '--import', tsxLoader(), sibling, 'up'] : [executable, 'up'];
}

/** Working directory a launch argv needs (only when tsx resolves from cwd). */
export function runnerLaunchDirectory(argv: string[]): string | undefined {
  const index = argv.indexOf('--import');
  const loader = index >= 0 ? argv[index + 1] : undefined;
  const script = argv[argv.length - 2];
  return loader === 'tsx' && script ? packageRoot(dirname(script)) : undefined;
}

function currentPlatform(): RunnerServicePlatform {
  return platformId(process.platform);
}

function platformId(value: string): RunnerServicePlatform {
  if ((platforms as readonly string[]).includes(value)) return value as RunnerServicePlatform;
  throw new Error('Unsupported platform: use --platform linux or darwin');
}

function interpolated(value: string, field: string): string {
  if (!value || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error(`Invalid ${field} for the runner service`);
  return value;
}

interface Prepared {
  slug: string;
  home: string;
  argv: string[];
  workingDirectory: string | undefined;
  coordinator: string | undefined;
  path: string;
  logs: { out: string; err: string };
}

function prepare(options: RunnerServiceTemplateOptions, platform: RunnerServicePlatform): Prepared {
  const slug = sanitizeScopeSlug(options.scopeId);
  const home = interpolated(options.postboxHome, 'POSTBOX_HOME');
  const argv = (options.argv ?? runnerLaunchArgv()).map((part) => interpolated(part, 'argv'));
  const logs = runnerLogFiles(slug, platform, home);
  return {
    slug,
    home,
    argv,
    workingDirectory: options.argv ? undefined : runnerLaunchDirectory(argv),
    coordinator: sanitizeCoordinatorUrl(options.coordinatorUrl ?? ''),
    path: interpolated(options.path ?? daemonPath(platform), 'PATH'),
    logs: { out: interpolated(logs.out, 'log path'), err: interpolated(logs.err, 'log path') },
  };
}

/** systemd.syntax(7) quoting: the whole setting value may be double quoted. */
function systemdSetting(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

/**
 * Environment=, WorkingDirectory= and Description= expand unit specifiers
 * (`%h`, `%n`, ...) after unquoting, so a literal percent sign must be doubled;
 * `$` keeps its ordinary meaning there (systemd.exec(5)).
 */
function systemdSpecifierSafe(value: string): string {
  return systemdSetting(value).replace(/%/g, '%%');
}

/** ExecStart word: additionally neutralises `${...}` variable expansion. */
function systemdWord(value: string): string {
  return systemdSpecifierSafe(value).replace(/\$/g, '$$');
}

/**
 * `StandardOutput=`/`StandardError=` are the exception: systemd (verified on
 * 259) does not unquote them, so the path is emitted bare and anything a bare
 * word cannot carry is refused instead of silently truncating the log path.
 */
function systemdLogPath(path: string): string {
  if (/[\s"'%\\]/.test(path))
    throw new Error(
      'POSTBOX_HOME must not contain spaces, quotes, % or backslashes for systemd log files',
    );
  return path;
}

const STOP_TIMEOUT_SECONDS = 300;

export function renderSystemdUnit(options: RunnerServiceTemplateOptions): string {
  const prepared = prepare(options, 'linux');
  return [
    '[Unit]',
    `Description=Postbox runner (${prepared.slug})`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'UMask=0077',
    `Environment=${systemdSpecifierSafe(`POSTBOX_HOME=${prepared.home}`)}`,
    ...(prepared.coordinator
      ? [`Environment=${systemdSpecifierSafe(`POSTBOX_COORDINATOR_URL=${prepared.coordinator}`)}`]
      : []),
    `Environment=${systemdSpecifierSafe(`PATH=${prepared.path}`)}`,
    ...(prepared.workingDirectory
      ? [`WorkingDirectory=${systemdSpecifierSafe(prepared.workingDirectory)}`]
      : []),
    `ExecStart=${prepared.argv.map(systemdWord).join(' ')}`,
    'KillSignal=SIGTERM',
    // Only the runner gets SIGTERM first; its provider children keep running
    // until the drain finishes (or the manager kills the group at the timeout).
    'KillMode=mixed',
    `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
    'Restart=on-failure',
    'RestartSec=5',
    `StandardOutput=append:${systemdLogPath(prepared.logs.out)}`,
    `StandardError=append:${systemdLogPath(prepared.logs.err)}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const XML_ENTITIES: Record<string, string> = {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  '"': '&quot;',
  "'": '&apos;',
};

function xml(value: string): string {
  return value
    .replace(/[<>&"']/g, (character) => XML_ENTITIES[character]!)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function xmlScalar(key: string, value: string): string[] {
  return [`  <key>${xml(key)}</key>`, `  <string>${xml(value)}</string>`];
}

export function renderLaunchdPlist(options: RunnerServiceTemplateOptions): string {
  const prepared = prepare(options, 'darwin');
  const label = runnerServiceName(prepared.slug, 'darwin');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...xmlScalar('Label', label),
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...prepared.argv.map((part) => `    <string>${xml(part)}</string>`),
    '  </array>',
    ...(prepared.workingDirectory ? xmlScalar('WorkingDirectory', prepared.workingDirectory) : []),
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ExitTimeOut</key>',
    `  <integer>${STOP_TIMEOUT_SECONDS}</integer>`,
    ...xmlScalar('StandardOutPath', prepared.logs.out),
    ...xmlScalar('StandardErrorPath', prepared.logs.err),
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...xmlScalar('HOME', interpolated(options.homeDir ?? homedir(), 'HOME')),
    ...xmlScalar('POSTBOX_HOME', prepared.home),
    ...(prepared.coordinator ? xmlScalar('POSTBOX_COORDINATOR_URL', prepared.coordinator) : []),
    ...xmlScalar('PATH', prepared.path),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Service-manager commands
// ---------------------------------------------------------------------------

export interface RunnerServiceTarget {
  platform: RunnerServicePlatform;
  slug: string;
  /** systemd unit including `.service`, or the launchd label. */
  unit: string;
  filePath: string;
  logs: { out: string; err: string };
  /** The file lives outside the platform's default lookup path. */
  customDirectory?: boolean;
}

// Shown when the user id is unavailable; it is a shell substitution on purpose.
const LAUNCHD_DOMAIN_FALLBACK = 'gui/$(id -u)';

function launchdDomain(suffix = ''): string {
  const uid = process.getuid?.();
  return uid === undefined ? `${LAUNCHD_DOMAIN_FALLBACK}${suffix}` : `gui/${uid}${suffix}`;
}

/** Printable shell word: safe characters pass through, anything else is single-quoted. */
export function shellQuote(word: string): string {
  if (word === LAUNCHD_DOMAIN_FALLBACK || word.startsWith(`${LAUNCHD_DOMAIN_FALLBACK}/`))
    return word;
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** A command line an operator can paste into a shell, spaces in paths included. */
export function formatCommand(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ');
}

export function runnerServiceCommands(
  step: 'start' | 'stop' | 'reload' | 'inspect' | 'logs',
  target: RunnerServiceTarget,
): string[][] {
  switch (step) {
    case 'start':
      return target.platform === 'linux'
        ? [
            // A unit outside the systemd lookup path must be linked in first.
            ...(target.customDirectory ? [['systemctl', '--user', 'link', target.filePath]] : []),
            ['systemctl', '--user', 'daemon-reload'],
            ['systemctl', '--user', 'enable', '--now', target.unit],
          ]
        : [['launchctl', 'bootstrap', launchdDomain(), target.filePath]];
    case 'stop':
      return target.platform === 'linux'
        ? [['systemctl', '--user', 'disable', '--now', target.unit]]
        : [['launchctl', 'bootout', launchdDomain(`/${target.unit}`)]];
    case 'reload':
      return target.platform === 'linux'
        ? [
            ['systemctl', '--user', 'daemon-reload'],
            ['systemctl', '--user', 'reset-failed', target.unit],
          ]
        : [];
    case 'inspect':
      return target.platform === 'linux'
        ? [['systemctl', '--user', 'status', target.unit]]
        : [['launchctl', 'print', launchdDomain(`/${target.unit}`)]];
    case 'logs':
      return [['tail', '-n', '100', '-f', target.logs.out]];
  }
}

/** Legacy launchctl spelling kept for macOS releases without `bootstrap`. */
export function legacyLaunchctlCommands(
  step: 'start' | 'stop',
  target: RunnerServiceTarget,
): string[][] {
  return step === 'start'
    ? [['launchctl', 'load', '-w', target.filePath]]
    : [['launchctl', 'unload', '-w', target.filePath]];
}

const EXEC_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = (STOP_TIMEOUT_SECONDS + 30) * 1_000;

const execFileAsync = promisify(execFile);
const defaultExecutor: ServiceExecutor = async (command, args, timeoutMs) => {
  const { stdout, stderr } = await execFileAsync(command, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

async function runCommands(
  io: RunnerServiceIo,
  commands: string[][],
  timeoutMs = EXEC_TIMEOUT_MS,
): Promise<void> {
  const exec = io.exec ?? defaultExecutor;
  for (const [command, ...args] of commands) {
    try {
      await exec(command!, args, timeoutMs);
    } catch (error) {
      const detail = error instanceof Error ? error.message.split('\n')[0] : 'failed';
      throw new Error(`${command} ${args.join(' ')}: ${detail}`);
    }
  }
}

// ---------------------------------------------------------------------------
// File hygiene
// ---------------------------------------------------------------------------

/**
 * Every existing ancestor of a service file must be a canonical directory: a
 * symlinked `--output-dir` or ancestor would otherwise redirect inspection or
 * unlink outside the directory the operator named. Nothing is created here.
 */
async function safeServiceParent(filePath: string): Promise<'present' | 'missing'> {
  const parent = dirname(filePath);
  if (parent === filePath) return 'present';
  if ((await safeServiceParent(parent)) === 'missing') return 'missing';
  try {
    const stat = await lstat(parent);
    if (!stat.isDirectory() || (await realpath(parent)) !== parent)
      throw new Error(`Unsafe service directory: ${parent}`);
    return 'present';
  } catch (error) {
    if (missing(error)) return 'missing';
    throw error;
  }
}

async function serviceFileState(filePath: string): Promise<'installed' | 'missing' | 'unsafe'> {
  if ((await safeServiceParent(filePath)) === 'missing') return 'missing';
  try {
    const stat = await lstat(filePath);
    return stat.isFile() && stat.nlink === 1 ? 'installed' : 'unsafe';
  } catch (error) {
    if (missing(error)) return 'missing';
    throw error;
  }
}

async function writeServiceFile(filePath: string, content: string): Promise<void> {
  const parent = dirname(filePath);
  await directory(parent);
  if ((await lstat(parent)).mode & 0o002)
    throw new Error('Service directory must not be world-writable');
  if ((await serviceFileState(filePath)) === 'unsafe') throw new Error('Unsafe service file');
  const temp = join(parent, `.postbox-service-${randomUUID()}`);
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await rename(temp, filePath);
  } finally {
    await unlink(temp).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

/** Removes a regular, single-link service file; the parent chain and leaf are rechecked first. */
async function removeServiceFile(filePath: string): Promise<boolean> {
  if ((await serviceFileState(filePath)) !== 'installed') return false;
  await unlink(filePath);
  return true;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface ServiceValues {
  platform?: string;
  'output-dir'?: string;
  home?: string;
  scope?: string;
  'dry-run'?: boolean;
  start?: boolean;
  json?: boolean;
}

export function parseServiceArgs(args: string[]): RunnerServiceCommand {
  let values: ServiceValues;
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        platform: { type: 'string' },
        'output-dir': { type: 'string' },
        home: { type: 'string' },
        scope: { type: 'string' },
        'dry-run': { type: 'boolean' },
        start: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : 'Invalid service option'}\n${RUNNER_SERVICE_USAGE}`,
    );
  }
  const [action, ...extra] = positionals;
  if (!action || !(actions as readonly string[]).includes(action) || extra.length)
    throw new Error(RUNNER_SERVICE_USAGE);
  const dryRun = values['dry-run'] === true;
  const start = values.start === true;
  if (start && action !== 'install')
    throw new Error('--start is only valid for install\n' + RUNNER_SERVICE_USAGE);
  if (dryRun && action === 'status')
    throw new Error('--dry-run is only valid for install or uninstall\n' + RUNNER_SERVICE_USAGE);
  const platform = values.platform === undefined ? undefined : platformId(values.platform);
  return {
    action: action as RunnerServiceAction,
    ...(platform !== undefined ? { platform } : {}),
    ...(values['output-dir'] !== undefined ? { outputDir: values['output-dir'] } : {}),
    ...(values.home !== undefined ? { home: values.home } : {}),
    ...(values.scope !== undefined && values.scope !== '' ? { scope: values.scope } : {}),
    dryRun,
    start,
    json: values.json === true,
  };
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/** The non-secret parts of `config.json` the service commands need. */
export interface RunnerConfigSummary {
  scopeId: string;
  coordinatorUrl: string | undefined;
  repoScope: string | null;
  hostId: string | null;
  hostLabel: string | null;
  roles: string[];
  capabilities: string[];
}

/**
 * Reads only the fields the service needs. `postbox up` validates the whole
 * config at startup; here a JSON object with a string scope is enough, and the
 * template still interpolates nothing but the sanitized slug and URL origin.
 */
async function readConfig(context: RunnerServiceContext): Promise<RunnerConfigSummary | undefined> {
  const value = await readLocalJson(join(context.home, 'config.json'));
  if (value === undefined) return undefined;
  const config = record(value);
  if (!config) throw new Error('A valid Postbox config is required. Run postbox join.');
  const text = (field: string): string | null =>
    typeof config[field] === 'string' ? (config[field] as string) : null;
  const list = (field: string): string[] =>
    Array.isArray(config[field])
      ? (config[field] as unknown[]).filter((item): item is string => typeof item === 'string')
      : [];
  return {
    scopeId: text('scopeId') ?? 'default',
    coordinatorUrl: text('coordinatorUrl') ?? undefined,
    repoScope: text('repoScope'),
    hostId: text('hostId'),
    hostLabel: text('hostLabel'),
    roles: list('allowedRoles').length ? list('allowedRoles') : list('roles'),
    capabilities: list('capabilities'),
  };
}

async function readDaemon(context: RunnerServiceContext) {
  const daemon = record(await readLocalJson(join(context.home, 'daemon.json')));
  const pid = typeof daemon?.pid === 'number' ? daemon.pid : null;
  const online = daemon?.online === true;
  const slots: unknown[] = Array.isArray(daemon?.slots) ? daemon.slots : [];
  return {
    pid,
    alive: online && pid !== null && processAlive(pid),
    // A paused runner finishes its active turns but takes no new work.
    draining: daemon?.draining === true || daemon?.paused === true,
    busySlots: typeof daemon?.busySlots === 'number' ? daemon.busySlots : null,
    maxSlots: typeof daemon?.maxSlots === 'number' ? daemon.maxSlots : null,
    provider: typeof daemon?.provider === 'string' ? daemon.provider : null,
    waitReason: typeof daemon?.waitReason === 'string' ? daemon.waitReason : null,
    quota: daemon?.quota ?? null,
    slots,
  };
}

interface ServicePlan {
  platform: RunnerServicePlatform;
  scopeId: string;
  slug: string;
  coordinator: string | undefined;
  filePath: string;
  template: RunnerServiceTemplateOptions;
  config: RunnerConfigSummary | undefined;
  /** The platform service manager can be driven: native platform, default location. */
  manageable: boolean;
  target: RunnerServiceTarget;
}

async function plan(
  context: RunnerServiceContext,
  command: RunnerServiceCommand,
): Promise<ServicePlan> {
  const platform = command.platform ?? currentPlatform();
  const config = await readConfig(context);
  const scopeId = command.scope ?? config?.scopeId ?? 'default';
  const slug = sanitizeScopeSlug(scopeId);
  // systemd addresses the unit by its file name; launchd by the bare label.
  const unit =
    platform === 'linux'
      ? runnerServiceFileName(slug, platform)
      : runnerServiceName(slug, platform);
  // Both destinations carry the platform suffix (`.service` / `.plist`).
  const filePath = command.outputDir
    ? join(resolve(command.outputDir), runnerServiceFileName(slug, platform))
    : runnerServiceFile(slug, platform);
  const coordinator = sanitizeCoordinatorUrl(
    config?.coordinatorUrl ?? context.env.POSTBOX_COORDINATOR_URL ?? '',
  );
  return {
    platform,
    scopeId,
    slug,
    coordinator,
    filePath,
    config,
    manageable: !command.outputDir && platform === process.platform,
    template: {
      postboxHome: context.home,
      scopeId,
      coordinatorUrl: coordinator,
      homeDir: homedir(),
      path: daemonPath(platform),
    },
    target: {
      platform,
      slug,
      unit,
      filePath,
      logs: runnerLogFiles(slug, platform, context.home),
      ...(command.outputDir ? { customDirectory: true } : {}),
    },
  };
}

function render(plan: ServicePlan): string {
  return plan.platform === 'linux'
    ? renderSystemdUnit(plan.template)
    : renderLaunchdPlist(plan.template);
}

function write(io: RunnerServiceIo, text: string): void {
  io.stdout.write(text);
}

async function install(
  context: RunnerServiceContext,
  command: RunnerServiceCommand,
  io: RunnerServiceIo,
) {
  if (command.start && command.outputDir)
    throw new Error('--start requires the default service directory; omit --output-dir');
  const service = await plan(context, command);
  if (command.start && !service.manageable)
    throw new Error('--start requires the native platform and default service directory');
  if (!command.dryRun) {
    // The spec treats an existing enrolled config.json as the enrollment marker;
    // the runner token itself is read by `postbox up` and never enters the unit.
    if (!service.config) throw new Error('A valid Postbox config is required. Run postbox join.');
    const credential = join(
      context.home,
      'credentials',
      encodeURIComponent(service.config.scopeId),
    );
    const enrolled = await lstat(credential).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!enrolled?.isFile())
      io.stderr.write(
        `Warning: runner credential ${credential} is missing; run postbox join before starting the service.\n`,
      );
  }
  const content = render(service);
  const name = runnerServiceName(service.slug, service.platform);
  const startCommands = runnerServiceCommands('start', service.target);
  const commands = [
    ...startCommands,
    ...runnerServiceCommands('inspect', service.target),
    ...runnerServiceCommands('logs', service.target),
  ];
  const summary = (state: object) =>
    JSON.stringify(
      {
        platform: service.platform,
        serviceName: name,
        filePath: service.filePath,
        scopeId: service.scopeId,
        postboxHome: context.home,
        coordinator: service.coordinator ?? null,
        commands: commands.map(formatCommand),
        ...state,
      },
      null,
      2,
    ) + '\n';
  if (command.dryRun) {
    if (command.json) write(io, summary({ content, dryRun: true }));
    else {
      // Stdout stays exactly the rendered unit/plist so it can be piped to a validator.
      write(io, content);
      io.stderr.write(
        `# Dry run: nothing written. Target: ${service.filePath}\n` +
          commands.map((argv) => `#   ${formatCommand(argv)}`).join('\n') +
          '\n',
      );
    }
    return;
  }
  await directory(join(context.home, 'logs'), true);
  await writeServiceFile(service.filePath, content);
  if (!command.json)
    write(
      io,
      [
        `Installed ${name} (${service.filePath})`,
        ...commands.map((argv) => `  ${formatCommand(argv)}`),
        '',
      ].join('\n'),
    );
  if (command.start) {
    await startService(io, service);
    if (!command.json) write(io, `Started ${name}\n`);
  }
  if (command.json) write(io, summary({ installed: true, started: command.start, dryRun: false }));
}

async function startService(io: RunnerServiceIo, service: ServicePlan): Promise<void> {
  if (!service.manageable)
    throw new Error('--start requires the native platform and default service directory');
  try {
    await runCommands(io, runnerServiceCommands('start', service.target));
  } catch (error) {
    if (service.platform !== 'darwin') throw error;
    await runCommands(io, legacyLaunchctlCommands('start', service.target));
  }
}

async function status(
  context: RunnerServiceContext,
  command: RunnerServiceCommand,
  io: RunnerServiceIo,
) {
  const service = await plan(context, command);
  const file = await serviceFileState(service.filePath);
  const daemon = await readDaemon(context);
  const state = {
    platform: service.platform,
    serviceName: runnerServiceName(service.slug, service.platform),
    filePath: service.filePath,
    scopeId: service.scopeId,
    postboxHome: context.home,
    installed: file === 'installed',
    unsafeServiceFile: file === 'unsafe',
    active: daemon.alive,
    pid: daemon.pid,
    draining: daemon.draining,
    busySlots: daemon.busySlots,
    maxSlots: daemon.maxSlots,
    provider: daemon.provider,
    waitReason: daemon.waitReason,
    quota: daemon.quota,
    slots: daemon.slots,
    enrolled: service.config !== undefined,
    repoScope: service.config?.repoScope ?? null,
    hostId: service.config?.hostId ?? null,
    hostLabel: service.config?.hostLabel ?? null,
    roles: service.config?.roles ?? [],
    capabilities: service.config?.capabilities ?? [],
    coordinator: service.coordinator ?? null,
  };
  if (command.json) {
    write(io, JSON.stringify(state, null, 2) + '\n');
    return;
  }
  write(
    io,
    [
      `Postbox runner ${state.serviceName}: ${file === 'missing' ? 'not installed' : file === 'unsafe' ? 'unsafe service file' : 'installed'}, ${daemon.alive ? 'active' : 'inactive'}`,
      `  file: ${state.filePath}`,
      `  scope: ${state.scopeId}${state.repoScope ? ` (${state.repoScope})` : ''}${state.hostLabel ? ` · host ${state.hostLabel}` : ''}`,
      `  roles: ${state.roles.join(', ') || 'none'}`,
      `  capabilities: ${state.capabilities.join(', ') || 'none'}`,
      `  coordinator: ${state.coordinator ?? 'unenrolled'}`,
      daemon.pid !== null
        ? `  runner: ${daemon.alive ? 'active' : 'stale'} pid ${daemon.pid} · ${daemon.draining ? 'draining (paused)' : 'accepting work'} · slots ${daemon.busySlots ?? '?'}/${daemon.maxSlots ?? '?'}${daemon.provider ? ` · ${daemon.provider}` : ''}${daemon.waitReason && daemon.waitReason !== 'none' ? ` · ${daemon.waitReason}` : ''}`
        : '  runner: no daemon state',
      ...daemon.slots.flatMap((slot, index) => {
        const value = record(slot);
        const phase = record(value?.pulse)?.phase;
        return [
          `    slot ${index + 1}: ${String(value?.kind ?? 'unknown')}${phase ? ` · ${String(phase)}` : ''}${value?.waitReason ? ` · waiting on ${String(value.waitReason)}` : ''}`,
        ];
      }),
      '',
    ].join('\n'),
  );
}

async function uninstall(
  context: RunnerServiceContext,
  command: RunnerServiceCommand,
  io: RunnerServiceIo,
) {
  const service = await plan(context, command);
  const file = await serviceFileState(service.filePath);
  const commands = [
    ...runnerServiceCommands('stop', service.target),
    ...runnerServiceCommands('reload', service.target),
  ];
  if (command.dryRun) {
    const summary = {
      platform: service.platform,
      serviceName: runnerServiceName(service.slug, service.platform),
      filePath: service.filePath,
      installed: file === 'installed',
      commands: commands.map(formatCommand),
      dryRun: true,
    };
    if (command.json) write(io, JSON.stringify(summary, null, 2) + '\n');
    else
      write(
        io,
        `# Dry run: nothing removed. ${file === 'missing' ? 'Not installed:' : 'Would remove:'} ${service.filePath}\n` +
          commands.map((argv) => `#   ${formatCommand(argv)}`).join('\n') +
          '\n',
      );
    return;
  }
  if (file === 'unsafe') throw new Error('Unsafe service file');
  let stopped = false;
  if (file === 'installed' && service.manageable) {
    stopped = await stopService(io, service, context);
  }
  const removed = await removeServiceFile(service.filePath);
  if (stopped)
    await runCommands(io, runnerServiceCommands('reload', service.target)).catch((error: unknown) =>
      io.stderr.write(`Warning: ${error instanceof Error ? error.message : 'reload failed'}\n`),
    );
  write(
    io,
    command.json
      ? JSON.stringify(
          {
            platform: service.platform,
            serviceName: runnerServiceName(service.slug, service.platform),
            filePath: service.filePath,
            removed,
            stopped,
            dryRun: false,
          },
          null,
          2,
        ) + '\n'
      : `${stopped ? 'Stopped ' : ''}${removed ? 'Removed' : 'Not installed'} ${service.filePath}\n`,
  );
}

/** Returns whether the service manager acknowledged the stop. */
async function stopService(
  io: RunnerServiceIo,
  service: ServicePlan,
  context: RunnerServiceContext,
): Promise<boolean> {
  let failure: unknown;
  try {
    await runCommands(io, runnerServiceCommands('stop', service.target), STOP_TIMEOUT_MS);
    return true;
  } catch (error) {
    failure = error;
  }
  if (service.platform === 'darwin') {
    try {
      await runCommands(io, legacyLaunchctlCommands('stop', service.target), STOP_TIMEOUT_MS);
      return true;
    } catch (error) {
      failure = error;
    }
  }
  const daemon = await readDaemon(context);
  if (daemon.alive)
    throw new Error(
      `Could not stop ${service.target.unit} (${failure instanceof Error ? failure.message : 'unknown'}). Runner process ${daemon.pid} is still running; stop it and retry.`,
    );
  io.stderr.write(
    `Warning: ${failure instanceof Error ? failure.message : 'stop failed'}; continuing\n`,
  );
  return false;
}

export async function runServiceCommand(
  context: RunnerServiceContext,
  command: RunnerServiceCommand,
  io: RunnerServiceIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<void> {
  switch (command.action) {
    case 'install':
      await install(context, command, io);
      return;
    case 'status':
      await status(context, command, io);
      return;
    case 'uninstall':
      await uninstall(context, command, io);
  }
}
