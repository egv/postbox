import { execFile, spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Value } from '@sinclair/typebox/value';
import {
  PREFLIGHT_MAX_BODY_BYTES,
  PreflightRequestSchema,
  type PreflightReport,
  type PreflightRequest,
} from '../contracts/preflight-charter';
import type { Config } from '../config/config';
import { PostboxError } from '../domain/errors';
import {
  classifyAttention,
  estimateTaskCount,
  inferSpecKeys,
  missingSpecSections,
  validateIssueSections,
} from '../domain/preflight';
import { normalizeTerritory, territoryOverlap } from '../domain/territory';
import { BUILTIN_ROLE_KEYS, type Caller, type CrewRole } from '../domain/types';
import type {
  CharterBundle,
  PreflightGateResult,
  PreflightIssueCheck,
} from '../domain/wave1-types';
import type { Store } from '../store/store';
import { CharterBudgetError, compileCharter } from './charter';
import type { CrewService } from './crew';
import { mergeCrewConfig, type ProjectConfigService } from './project-config';
import type { ProjectResolver } from './project-resolver';
import { BUILTIN_ROLE_PRESETS } from './role-presets';
import { assertLegacyAccess } from './shared-access';
import { canonicalizeRepoPath, parseRepoRoots, safeModel, safeRef, safeToken } from './spawner';

const MAX_SPEC_BYTES = 256 * 1024;
const MAX_SPEC_REFERENCES = 32;
const PREFLIGHT_TARGET_MS = 100;
const PROJECT_LOOKUP_LIMIT_MS = 50;
const PROJECT_LOOKUP_TIMEOUT = Symbol('project lookup timeout');

interface PreflightDependencies {
  config: Config;
  store: Store;
  projectConfig: ProjectConfigService;
  projectResolver: ProjectResolver;
  crew: Pick<CrewService, 'registry'>;
}

const readOnlyGit = ['-c', 'core.fsmonitor=false'];

function gitOptions(repoPath: string) {
  return {
    cwd: repoPath,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_CEILING_DIRECTORIES: dirname(repoPath),
      GIT_OPTIONAL_LOCKS: '0',
    },
    timeout: 1000,
  };
}

function git(repoPath: string, ...args: string[]): Promise<string | null> {
  return new Promise((finish) => {
    execFile(
      'git',
      [...readOnlyGit, ...args],
      { ...gitOptions(repoPath), encoding: 'utf8', maxBuffer: 256 * 1024 },
      (error, stdout) => finish(error ? null : stdout.trim()),
    );
  });
}

async function readGitlinks(repoPath: string): Promise<string[] | null> {
  const child = spawn('git', [...readOnlyGit, 'ls-files', '--stage', '-z'], {
    ...gitOptions(repoPath),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = new Promise<boolean>((finish) => {
    child.once('error', () => finish(false));
    child.once('close', (code) => finish(code === 0));
  });
  const gitlinks: string[] = [];
  let remainder = '';
  try {
    const stream = child.stdout.setEncoding('utf8') as AsyncIterable<string>;
    for await (const chunk of stream) {
      const records = (remainder + chunk).split('\0');
      remainder = records.pop() ?? '';
      for (const record of records) {
        const gitlink = /^160000 [0-9a-f]+ [0-3]\t([\s\S]+)$/.exec(record)?.[1];
        if (gitlink) gitlinks.push(gitlink);
      }
    }
  } catch {
    return null;
  }
  return (await exited) && !remainder ? gitlinks : null;
}

async function readWorktree(
  repoPath: string,
): Promise<{ clean: boolean | null; baseSha: string | null }> {
  const unavailable = { clean: null, baseSha: null };
  const [root, keys, gitlinks] = await Promise.all([
    git(repoPath, 'rev-parse', '--show-toplevel'),
    git(repoPath, 'config', '--null', '--name-only', '--list'),
    readGitlinks(repoPath),
  ]);
  if (root !== repoPath || keys === null) return unavailable;
  // Git can consult content filters when it compares a stale index entry.
  const overrides = [...new Set(keys.split('\0'))].flatMap((key) => {
    const option = /^filter\..+\.(clean|process|required)$/.exec(key)?.[1];
    return option ? ['-c', `${key}=${option === 'required' ? 'false' : ''}`] : [];
  });
  const status = await git(
    repoPath,
    ...overrides,
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=dirty',
  );
  if (status === null) return unavailable;
  const [head, ...records] = status.split('\0');
  const oid = /^# branch\.oid (\(initial\)|[0-9a-f]+)$/.exec(head ?? '')?.[1];
  if (!oid) return unavailable;
  const baseSha = oid === '(initial)' ? null : oid;
  if (records.some((record) => record && !record.startsWith('# ')))
    return { clean: false, baseSha };

  // Check each nested worktree with its own filters disabled and optional locks off.
  if (gitlinks === null) return { clean: null, baseSha };
  const prefix = repoPath.endsWith(sep) ? repoPath : repoPath + sep;
  for (const gitlink of gitlinks) {
    const submodule = resolve(repoPath, gitlink);
    if (submodule === repoPath || !submodule.startsWith(prefix)) return { clean: null, baseSha };
    try {
      confinedDirectory(submodule);
    } catch {
      return { clean: null, baseSha };
    }
    const { clean } = await readWorktree(submodule);
    if (clean !== true) return { clean, baseSha };
  }
  return { clean: true, baseSha };
}

function check(
  code: string,
  message: string,
  severity: PreflightIssueCheck['severity'] = 'blocking',
  section: string | null = null,
): PreflightIssueCheck {
  return { code, message, severity, section };
}

function confinedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || realpathSync(path) !== path) throw new Error('unsafe directory');
}

function specMarkdown(repoPath: string, reference: string): string {
  const root = join(repoPath, 'specs');
  confinedDirectory(root);
  let key = reference;
  if (/^\d+$/.test(key)) {
    const matches = readdirSync(root).filter((name) => name === key || name.startsWith(`${key}-`));
    if (matches.length > 1) throw new PostboxError('CONFLICT', 'spec prefix is ambiguous');
    key = matches[0] ?? key;
  }
  const directory = join(root, key);
  confinedDirectory(directory);
  const path = join(directory, 'spec.md');
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.size > MAX_SPEC_BYTES || realpathSync(path) !== path) {
    throw new Error('unsafe spec file');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.size !== entry.size ||
      realpathSync(path) !== path
    ) {
      throw new Error('spec changed while opening');
    }
    const bytes = Buffer.alloc(entry.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size !== entry.size || bytes.subarray(0, size).includes(0))
      throw new Error('invalid spec file');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

function specChecks(
  repoPath: string,
  refs: readonly string[],
  headings: readonly string[],
  inline: string,
): PreflightIssueCheck[] {
  if (!headings.length) return [];
  if (!refs.length) {
    return missingSpecSections(inline, headings).map((heading) =>
      check(
        'GATE_MISSING_SECTIONS',
        `Add the ${heading} heading to the brief or supply a spec key.`,
        'blocking',
        heading,
      ),
    );
  }
  if (refs.length > MAX_SPEC_REFERENCES) {
    return [check('GATE_SPEC_AMBIGUOUS', 'Choose a single specKey to check this brief.')];
  }
  return refs.flatMap((reference) => {
    try {
      const markdown = specMarkdown(repoPath, reference);
      return missingSpecSections(markdown, headings).map((heading) =>
        check(
          'GATE_MISSING_SECTIONS',
          `Spec ${reference} is missing the ${heading} heading.`,
          'blocking',
          heading,
        ),
      );
    } catch (error) {
      if (error instanceof PostboxError && error.code === 'CONFLICT')
        return [check('GATE_SPEC_AMBIGUOUS', `Specify the full key for spec ${reference}.`)];
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return [check('GATE_SPEC_NOT_FOUND', `No spec.md found for spec ${reference}.`)];
      return [check('PREFLIGHT_SPEC_UNREADABLE', `Could not safely read spec ${reference}.`)];
    }
  });
}

function resolveRepository(repoPath: string, config: Config): string {
  const path = canonicalizeRepoPath(
    repoPath,
    parseRepoRoots(process.env.POSTBOX_REPO_ROOTS),
    config.authMode === 'multi',
  );
  if (!lstatSync(path).isDirectory())
    throw new PostboxError('INVALID_BODY', 'repoPath is not a directory');
  return path;
}

async function resolveLaunchProject(
  resolver: ProjectResolver,
  repoPath: string,
  explicit: string | undefined,
  deadline: number,
  checks: PreflightIssueCheck[],
): Promise<string | null> {
  if (explicit) return explicit;

  const timeoutMs = Math.max(0, Math.min(PROJECT_LOOKUP_LIMIT_MS, deadline - performance.now()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolved: string | undefined;
  let lookupFailure: 'timeout' | 'failed' | undefined;
  try {
    const timeout = new Promise<typeof PROJECT_LOOKUP_TIMEOUT>((finish) => {
      timer = setTimeout(finish, timeoutMs, PROJECT_LOOKUP_TIMEOUT);
    });
    const result = await Promise.race([resolver.resolve(repoPath), timeout]);
    if (result === PROJECT_LOOKUP_TIMEOUT) lookupFailure = 'timeout';
    else resolved = result;
  } catch {
    lookupFailure = 'failed';
  } finally {
    clearTimeout(timer);
  }

  const candidate = resolved ?? process.env.POSTBOX_BB_PROJECT;
  let bbProject: string | null = null;
  if (candidate) {
    try {
      bbProject = safeToken(candidate, 'bbProject');
    } catch (error) {
      if (!(error instanceof PostboxError)) throw error;
      checks.push(
        check('PREFLIGHT_PROJECT_INVALID', 'The BB launch project identifier is invalid.'),
      );
    }
  }
  if (lookupFailure) {
    const timedOut = lookupFailure === 'timeout';
    checks.push(
      check(
        timedOut ? 'PREFLIGHT_PROJECT_LOOKUP_TIMEOUT' : 'PREFLIGHT_PROJECT_LOOKUP_FAILED',
        timedOut
          ? 'BB project lookup exceeded the preflight deadline.'
          : 'BB project lookup failed.',
        bbProject ? 'warning' : 'blocking',
      ),
    );
  } else if (!candidate) {
    checks.push(
      check(
        'PREFLIGHT_PROJECT_UNRESOLVED',
        'No BB project matched this checkout or was configured as a fallback.',
      ),
    );
  }
  return bbProject;
}

async function inspectGit(
  repoPath: string,
  input: PreflightRequest,
  requireClean: boolean,
  checks: PreflightIssueCheck[],
): Promise<
  Pick<NonNullable<PreflightReport['resolvedConfig']>, 'clean' | 'baseBranch' | 'baseSha'>
> {
  const worktree = input.isolation === 'worktree';
  const baseBranch = input.baseBranch ?? (worktree ? 'main' : null);
  if (worktree && baseBranch !== null) {
    if ((await git(repoPath, 'rev-parse', '--show-toplevel')) !== repoPath) {
      checks.push(
        check(
          'PREFLIGHT_GIT_UNAVAILABLE',
          'repoPath must be the root of an accessible Git checkout.',
        ),
      );
      return { clean: null, baseBranch, baseSha: null };
    }
    const ref =
      baseBranch.startsWith('refs/heads/') || baseBranch.startsWith('refs/remotes/')
        ? baseBranch
        : `refs/heads/${baseBranch}`;
    const baseSha = await git(
      repoPath,
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{commit}`,
    );
    if (baseSha === null)
      checks.push(
        check(
          'PREFLIGHT_BASE_BRANCH_NOT_FOUND',
          `Base branch ${baseBranch} could not be resolved.`,
        ),
      );
    return { clean: null, baseBranch, baseSha };
  }

  const { clean, baseSha } = await readWorktree(repoPath);
  if (clean === null)
    checks.push(check('PREFLIGHT_GIT_UNAVAILABLE', 'Could not check Git working tree status.'));
  if (clean === false)
    checks.push(
      check(
        'PREFLIGHT_DIRTY_CHECKOUT',
        'The shared checkout has uncommitted changes.',
        requireClean ? 'blocking' : 'warning',
      ),
    );
  return { clean, baseBranch, baseSha };
}

function summarize(report: PreflightReport & PreflightGateResult): PreflightReport {
  const blocking = report.checks.filter(({ severity }) => severity === 'blocking');
  const ownerReason = blocking.find(({ code }) => classifyAttention(code).ownerNeeded);
  const { attentionTier, ownerNeeded } = classifyAttention(
    ownerReason?.code ?? blocking[0]?.code ?? 'ready',
  );
  const ready = blocking.length === 0;
  return { ...report, passed: ready, ready, ownerNeeded, attentionTier };
}

export async function runPreflightGate(
  deps: PreflightDependencies,
  caller: Caller,
  raw: unknown,
): Promise<PreflightReport> {
  const deadline = performance.now() + PREFLIGHT_TARGET_MS;
  const { config, store, projectConfig, projectResolver, crew } = deps;
  assertLegacyAccess(store, caller.tenantId, caller.actorId);
  if (
    !Value.Check(PreflightRequestSchema, raw) ||
    Buffer.byteLength(JSON.stringify(raw)) > PREFLIGHT_MAX_BODY_BYTES
  ) {
    throw new PostboxError('INVALID_BODY', 'invalid preflight request');
  }
  const input = raw;
  if (input.baseBranch) safeRef(input.baseBranch, 'baseBranch');
  if (input.bbProject) safeToken(input.bbProject, 'bbProject');
  let territory: string[];
  try {
    territory = normalizeTerritory(input.territory);
  } catch {
    throw new PostboxError('INVALID_BODY', 'invalid territory prefix');
  }

  const checks: PreflightIssueCheck[] = [];
  const issue = input.issueBody ?? input.brief;
  const report: PreflightReport & PreflightGateResult = {
    ready: false,
    passed: false,
    ownerNeeded: false,
    attentionTier: 'needs_triage',
    checks,
    charterSha256: null,
    charter: null,
    estimatedTaskCount: issue ? estimateTaskCount(issue) : null,
    resolvedConfig: null,
    territoryOverlaps: [],
  };
  let repoPath: string;
  try {
    repoPath = resolveRepository(input.repoPath, config);
  } catch (error) {
    if (error instanceof PostboxError && error.code === 'FORBIDDEN') throw error;
    checks.push(
      check('PREFLIGHT_REPO_INVALID', 'repoPath must resolve to an existing repository directory.'),
    );
    return summarize(report);
  }

  // Reading the store directly avoids CrewRolesService.list's lazy seeding writes.
  const global = new Map(BUILTIN_ROLE_PRESETS.map((role) => [role.key, role]));
  for (const role of store.listRoleDefinitions(caller.tenantId)) global.set(role.key, role);
  let fileConfig: ReturnType<ProjectConfigService['read']>;
  let merged: ReturnType<typeof mergeCrewConfig>;
  try {
    fileConfig = projectConfig.read(repoPath);
    merged = mergeCrewConfig([...global.values()], fileConfig);
  } catch (error) {
    if (!(error instanceof PostboxError)) throw error;
    checks.push(check('PREFLIGHT_CONFIG_INVALID', error.message));
    return summarize(report);
  }
  const gate = fileConfig.gate;
  const strict = !!(input.strictIssueSections || gate?.strictIssueSections);
  if (issue !== undefined || strict) checks.push(...validateIssueSections(issue ?? '', strict));
  const refs = input.specKey
    ? [input.specKey]
    : inferSpecKeys([input.brief, input.issueBody].join('\n'));
  checks.push(...specChecks(repoPath, refs, gate?.requireSpecSections ?? [], issue ?? ''));

  try {
    const compiled = compileCharter(repoPath, fileConfig.stacks);
    const charter: CharterBundle = compiled;
    report.charter = compiled;
    report.charterSha256 = charter.charterSha256;
    if (compiled.exceededSoftLineTarget)
      checks.push(
        check(
          'CHARTER_LINE_TARGET',
          `Charter has ${compiled.lineCount} lines. The target is ${compiled.targetLines}.`,
          'warning',
        ),
      );
  } catch (error) {
    if (!(error instanceof PostboxError)) throw error;
    checks.push(
      check(
        error instanceof CharterBudgetError ? error.reason : 'PREFLIGHT_CHARTER_INVALID',
        error.message,
      ),
    );
  }

  const gitDetails = await inspectGit(
    repoPath,
    input,
    gate?.requireCleanSharedCheckout ?? false,
    checks,
  );
  if (territory.length) {
    report.territoryOverlaps = crew.registry(caller, repoPath).flatMap((peer) => {
      const overlaps = territoryOverlap(territory, peer.territory);
      return overlaps.length ? [{ runId: peer.id, title: peer.title, overlaps }] : [];
    });
  }
  const roles = merged.roles.map(({ key, kind, provider, model, reasoningLevel }) => ({
    key,
    kind,
    provider: provider ?? null,
    model:
      (Object.hasOwn(BUILTIN_ROLE_KEYS, key) ? config.defaultModels[key as CrewRole] : undefined) ??
      model ??
      null,
    reasoningLevel: reasoningLevel ?? null,
  }));
  for (const { key, model, provider, reasoningLevel } of roles) {
    try {
      if (model !== null) safeModel(model, 'model');
      if (provider !== null) safeToken(provider, 'provider');
      if (reasoningLevel !== null) safeToken(reasoningLevel, 'reasoningLevel');
    } catch (error) {
      if (!(error instanceof PostboxError)) throw error;
      checks.push(
        check(
          'PREFLIGHT_ROLE_INVALID',
          `Role ${key} has an ${error.message} pin.`,
          'blocking',
          key,
        ),
      );
    }
  }
  const bbProject = await resolveLaunchProject(
    projectResolver,
    repoPath,
    input.bbProject,
    deadline,
    checks,
  );
  report.resolvedConfig = {
    repoPath,
    bbProject,
    isolation: input.isolation ?? 'shared',
    ...gitDetails,
    roles,
    maxParallelWorkers:
      input.workers ?? merged.maxParallelWorkers ?? config.defaultProjectMaxWorkers,
    capacity: { live: store.countLiveCrewWorkers(caller.tenantId), maxWorkers: config.maxWorkers },
  };
  return summarize(report);
}

export class PreflightService {
  constructor(private readonly deps: PreflightDependencies) {}

  run(caller: Caller, request: unknown): Promise<PreflightReport> {
    return runPreflightGate(this.deps, caller, request);
  }
}
