import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { findExecutable } from '../adapters/providers/runtime';
import { readAvailableMemoryMb } from '../adapters/quota-ram-guard';
import type { Config } from '../config/config';
import { isInputId } from '../contracts/crew-input';
import type { Clock } from '../domain/clock';
import {
  ALL_DOCTOR_SCOPES,
  computeDoctorRevision,
  deriveDoctorReportStatus,
  type ContextToolName,
  type ContextToolStatus,
  type DoctorFinding,
  type DoctorRepairResult,
  type DoctorReport,
  type DoctorScope,
  type DrainAction,
  type DrainStatus,
  type ProcessMemorySummary,
} from '../domain/doctor';
import { PostboxError } from '../domain/errors';
import {
  DEFAULT_TENANT,
  type CrewChangeRecord,
  type CrewMember,
  type CrewRun,
} from '../domain/types';
import { MemoryStore } from '../store/memory';
import { SqliteStore } from '../store/sqlite/sqlite-store';
import type { Store } from '../store/store';
import { compileCharter } from './charter';
import { validateCrewFileConfig } from './project-config';
import { canonicalizeRepoPath, parseRepoRoots } from './spawner';

interface DoctorOptions {
  scopes?: readonly DoctorScope[];
  repoPath?: string;
}

interface ReportContext {
  tenantId: string;
  scopes: DoctorScope[];
  repoPath?: string;
}

type DrainState = Pick<DrainStatus, 'draining' | 'reason' | 'armedAt'>;
type Finding = Omit<DoctorFinding, 'repairable' | 'repairCommand'> & { repair?: () => void };
type FindingDetails = Omit<Finding, 'id' | 'scope'>;

const clearDrain: DrainState = { draining: false, armedAt: null, reason: null };
const contextToolNames: readonly ContextToolName[] = ['git', 'gh', 'rg', 'ast-grep'];
const maxReports = 256;
const maxRepoFileBytes = 32_768;
const terminalRuns = new Set<CrewRun['state']>(['done', 'stopped', 'failed']);
const activeRuns = new Set<CrewRun['state']>(['planning', 'executing', 'reviewing']);

function canPrepareLookup(db: unknown): db is { prepare(sql: string): { get(): unknown } } {
  return (
    typeof db === 'object' && db !== null && 'prepare' in db && typeof db.prepare === 'function'
  );
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function finding(scope: DoctorScope, details: FindingDetails, ...identity: string[]): Finding {
  const { code } = details;
  const id = identity.length ? `${code}-${hash(JSON.stringify(identity)).slice(0, 24)}` : code;
  return { id, scope, ...details };
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function terminalMember(member?: CrewMember): boolean {
  return member?.state === 'dead' || member?.state === 'finished';
}

function unknownRecoveryDispatches(records: readonly CrewChangeRecord[], now: number): string[] {
  const byKey = new Map(records.map((record) => [record.key, record]));
  return records.flatMap(({ key, payload, result }) => {
    if (payload.type !== 'intent') {
      return payload.type === 'settlement' &&
        result.status === 'unknown' &&
        (!key.endsWith(':settled') || !byKey.has(key.slice(0, -':settled'.length)))
        ? [key]
        : [];
    }
    const { memberId, reviewId, deadline } = payload;
    if (
      typeof memberId !== 'string' ||
      !memberId ||
      !(reviewId === null || (typeof reviewId === 'string' && reviewId))
    )
      return [key];
    const settlement = byKey.get(`${key}:settled`);
    if (!settlement) return typeof deadline === 'string' && Date.parse(deadline) > now ? [] : [key];
    const settled =
      settlement.payload.type === 'settlement' &&
      settlement.payload.memberId === memberId &&
      settlement.payload.reviewId === reviewId &&
      (settlement.result.status === 'joined' || settlement.result.status === 'failed');
    return settled ? [] : [key];
  });
}

function staleRevision(): PostboxError {
  return new PostboxError(
    'CONFLICT',
    'STALE_DOCTOR_REVISION: diagnostic state has drifted; re-run postbox doctor',
  );
}

function withVerifiedEntry<T>(
  path: string,
  directory: boolean,
  use: (fd: number, size: number) => T,
): T | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  const unsafe = () =>
    new PostboxError(
      'FORBIDDEN',
      `${path} must be a real ${directory ? 'directory' : 'regular file'} without symlinks`,
    );
  if (!(directory ? entry.isDirectory() : entry.isFile()) || realpathSync(path) !== path)
    throw unsafe();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || realpathSync(path) !== path)
      throw unsafe();
    return use(fd, opened.size);
  } finally {
    closeSync(fd);
  }
}

function readBounded(fd: number, size: number, limit: number): Buffer {
  const tooLarge = () =>
    new PostboxError('INVALID_BODY', `.postbox/crew.yaml exceeds the ${limit}-byte limit`);
  if (size > limit) throw tooLarge();
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const count = readSync(fd, buffer, length, buffer.length - length, null);
    if (count === 0) break;
    length += count;
  }
  if (length > limit) throw tooLarge();
  return buffer.subarray(0, length);
}

export class DoctorService {
  private drain: DrainState = clearDrain;
  private readonly knownRunTenants = new Set([DEFAULT_TENANT]);
  private readonly reports = new Map<string, { context: ReportContext; revision: number }>();

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<Config, 'authMode' | 'crewFileMaxBytes' | 'shared'>,
    private readonly repoRoots = parseRepoRoots(process.env.POSTBOX_REPO_ROOTS),
  ) {}

  async diagnose(tenantId: string, options: DoctorOptions = {}): Promise<DoctorReport> {
    const context: ReportContext = {
      tenantId,
      scopes: ALL_DOCTOR_SCOPES.filter((scope) =>
        options.scopes
          ? options.scopes.includes(scope)
          : scope !== 'repo' || options.repoPath !== undefined,
      ),
      repoPath: options.repoPath,
    };
    const host = await inspectHost(context.scopes.includes('host'));
    const now = this.clock.now();
    const snapshot = this.snapshot(context, now, host);
    const { revision, findings, status, drain, contextTools } = snapshot;
    const reportId = hash(JSON.stringify([context, revision]));
    this.reports.delete(reportId);
    this.reports.set(reportId, { context, revision });
    if (this.reports.size > maxReports) {
      const oldest = this.reports.keys().next();
      if (!oldest.done) this.reports.delete(oldest.value);
    }
    return {
      reportId,
      generatedAt: now.toISOString(),
      revision,
      status,
      upgradeReady: drain.upgradeReady,
      drain,
      contextTools,
      processMemory: host.processMemory,
      findings: findings.map(({ repair, ...detail }) => ({
        ...detail,
        repairable: !!repair,
        repairCommand: repair
          ? `postbox doctor repair ${reportId} ${detail.id} --revision ${revision}`
          : null,
      })),
    };
  }

  async repair(
    tenantId: string,
    input: { reportId: string; findingId: string; revision: number; repoPath?: string },
  ): Promise<DoctorRepairResult> {
    const previous = this.reports.get(input.reportId);
    if (
      !previous ||
      previous.context.tenantId !== tenantId ||
      previous.revision !== input.revision ||
      (input.repoPath !== undefined && previous.context.repoPath !== input.repoPath)
    )
      throw staleRevision();

    const { context } = previous;
    const host = await inspectHost(context.scopes.includes('host'));
    return this.store.transaction(() => {
      const now = this.clock.now();
      const current = this.snapshot(context, now, host);
      if (current.revision !== input.revision) throw staleRevision();
      const repair = current.findings.find(({ id }) => id === input.findingId)?.repair;
      if (!repair) throw new PostboxError('CONFLICT', 'doctor finding is not repairable');
      repair();
      const { revision: newRevision } = this.snapshot(context, now, host);
      return { applied: true, findingId: input.findingId, newRevision };
    });
  }

  getDrainStatus(tenantId: string): DrainStatus {
    const runs = this.store.listCrewRuns(tenantId);
    const members = runs.flatMap(({ id }) => this.store.listCrewMembers(id));
    return this.drainStatus(runs, members, this.canVerifyEngineIdle(tenantId));
  }

  updateDrain(tenantId: string, input: { action?: DrainAction; reason?: string }): DrainStatus {
    if (input.action === 'arm') {
      this.drain = {
        draining: true,
        armedAt: this.clock.now().toISOString(),
        reason: input.reason ?? null,
      };
    } else if (input.action === 'resume') {
      this.drain = clearDrain;
    }
    return this.getDrainStatus(tenantId);
  }

  assertRunAdmissionAllowed(): void {
    if (this.drain.draining)
      throw new PostboxError('CONFLICT', 'engine is draining for maintenance');
  }

  trackRunTenant(tenantId: string): void {
    this.knownRunTenants.add(tenantId);
  }

  private canVerifyEngineIdle(tenantId: string): boolean {
    // Read the engine-owned stores on their existing connection or map so
    // readiness includes planning members from tenants that have never called doctor.
    try {
      if (this.store instanceof SqliteStore) {
        const db: unknown = Reflect.get(this.store, 'db');
        if (!canPrepareLookup(db)) return false;
        const row = db
          .prepare(
            "SELECT EXISTS(SELECT 1 FROM crew_member WHERE state IN ('active', 'spawning')) AS live",
          )
          .get();
        return (
          typeof row === 'object' &&
          row !== null &&
          'live' in row &&
          (row.live === 0 || row.live === 0n)
        );
      }
      if (this.store instanceof MemoryStore) {
        const crewMembers: unknown = Reflect.get(this.store, 'crewMembers');
        if (!(crewMembers instanceof Map)) return false;
        const members: ReadonlyMap<unknown, unknown> = crewMembers;
        for (const member of members.values()) {
          if (
            typeof member !== 'object' ||
            member === null ||
            !('state' in member) ||
            (member.state !== 'dead' && member.state !== 'finished')
          )
            return false;
        }
        return true;
      }
    } catch {
      return false;
    }

    // Custom stores only have the tenant-scoped counter and discovery indexes.
    // The existing fallback applies to the local default-tenant listener.
    if (this.config.authMode !== 'local' || this.config.shared || tenantId !== DEFAULT_TENANT)
      return false;
    this.trackRunTenant(tenantId);
    for (const presence of this.store.listOnlinePresenceAllTenants())
      this.trackRunTenant(presence.tenantId);
    let cursor = '';
    for (;;) {
      const runs = this.store.listCapacityCandidates(cursor, 128);
      for (const run of runs) this.trackRunTenant(run.tenantId);
      const last = runs.at(-1);
      if (!last || runs.length < 128) break;
      cursor = last.id;
    }
    // Count live members independently of the run listing, including when a
    // stored live member has no matching run in the current snapshot.
    return [...this.knownRunTenants].every(
      (knownTenant) => this.store.countLiveCrewWorkers(knownTenant) === 0,
    );
  }

  private drainStatus(runs: CrewRun[], members: CrewMember[], engineIdle: boolean): DrainStatus {
    const activeMembers = members.filter(({ state }) => state === 'active').length;
    const spawningMembers = members.filter(({ state }) => state === 'spawning').length;
    return {
      ...this.drain,
      activeRuns: runs.filter(({ state }) => activeRuns.has(state)).length,
      activeMembers,
      spawningMembers,
      upgradeReady: activeMembers === 0 && spawningMembers === 0 && engineIdle,
    };
  }

  private snapshot(
    context: ReportContext,
    now: Date,
    host: Awaited<ReturnType<typeof inspectHost>>,
  ) {
    const repo = context.scopes.includes('repo') ? this.inspectRepo(context.repoPath) : null;
    const findings = [...host.findings, ...(repo?.findings ?? [])];
    let blocked = host.blocked || repo?.blocked === true;
    let drain = this.drainStatus([], [], false);
    let storeState: ReturnType<DoctorService['inspectStore']>['state'] | null = null;
    try {
      const inspected = this.inspectStore(context, now);
      drain = this.drainStatus(
        inspected.state.runs,
        inspected.state.members,
        this.canVerifyEngineIdle(context.tenantId),
      );
      storeState = inspected.state;
      findings.push(...inspected.findings);
    } catch {
      blocked = true;
      findings.push(
        finding('sqlite', {
          code: 'SQLITE_UNAVAILABLE',
          severity: 'error',
          title: 'Engine state could not be inspected',
          observed: 'A required store read failed',
          expected: 'Reachable and readable engine state',
          impact: 'Doctor cannot verify the diagnostic revision or drain readiness',
        }),
      );
    }
    findings.sort(byId);
    const revision = computeDoctorRevision({
      tenantId: context.tenantId,
      scopes: context.scopes,
      storeState,
      drain,
      repo: repo?.state,
      contextTools: host.tools,
      blocked,
      findings: findings.map(({ repair, ...detail }) => ({ ...detail, repairable: !!repair })),
    });
    return {
      revision,
      findings,
      status: deriveDoctorReportStatus(findings, blocked),
      drain,
      contextTools: host.tools,
    };
  }

  private inspectStore({ tenantId, scopes }: ReportContext, now: Date) {
    const runs = this.store.listCrewRuns(tenantId).sort(byId);
    const members = runs.flatMap(({ id }) => this.store.listCrewMembers(id)).sort(byId);
    const reservations = this.store.listHeldReservations(tenantId).sort(byId);
    const identities = this.store
      .listInput('identity', { tenantId })
      .sort((a, b) => a.sequence - b.sequence);
    const launches = this.store
      .listInput('launch', { tenantId })
      .sort((a, b) => a.sequence - b.sequence);
    const sessions = this.store
      .listSharedSessions(tenantId)
      .sort((a, b) => byId({ id: a.sessionId }, { id: b.sessionId }));
    const quotas = this.store
      .listSlotQuotaStates(tenantId)
      .sort((a, b) =>
        byId(
          { id: JSON.stringify([a.nodeId, a.provider]) },
          { id: JSON.stringify([b.nodeId, b.provider]) },
        ),
      );
    const recoveryJournal = runs.map(({ id }) =>
      this.store
        .listCrewRecords(tenantId, id)
        .filter(({ kind }) => kind === 'review_recovery_dispatch')
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    );
    const attributable = this.store.attributableCrewIdentity;
    const unresolved = identities.filter(
      ({ value, index }) =>
        value.state === 'pending' || value.state === 'ambiguous' || index === 'unresolved',
    );
    const findings: Finding[] = [];
    const threadEvidence = [];
    if (scopes.includes('sqlite')) {
      if (!attributable) {
        findings.push(
          finding('sqlite', {
            code: 'UNBLESSED_IDENTITY_LINEAGE',
            severity: 'warning',
            title: 'Crew identity lineage is unblessed',
            observed: `Unblessed lineage with ${unresolved.length} unresolved identity records`,
            expected: 'Crew identity lineage verified by host reconciliation',
            impact: 'Native owner operations can be restricted',
          }),
        );
      }
      for (const { key, runId, value, memberIndex } of unresolved) {
        const member = this.store.getCrewMember(tenantId, key);
        const threadId =
          typeof value.threadId === 'string' && isInputId(value.threadId)
            ? value.threadId
            : undefined;
        const indexed = threadId ? this.store.input('thread', tenantId, '', threadId) : undefined;
        const mapped = threadId ? members.some(({ bbThreadId }) => bbThreadId === threadId) : false;
        const owner = threadId ? this.store.hasSupervisionThread(tenantId, threadId) : false;
        threadEvidence.push({ runId, key, memberState: member?.state, indexed, mapped, owner });
        // Host reconciliation must account for unidentified child threads.
        const repair =
          value.state === 'ambiguous' &&
          threadId !== undefined &&
          (!member || terminalMember(member))
            ? () => {
                if (!mapped && !owner && !indexed?.value.owner)
                  this.store.saveInput({
                    kind: 'thread',
                    tenantId,
                    runId: '',
                    key: threadId,
                    value: {
                      ...indexed?.value,
                      memberId: indexed?.value.memberId ?? key,
                      quarantined: true,
                    },
                  });
                this.store.saveInput({
                  kind: 'identity',
                  tenantId,
                  runId,
                  key,
                  memberIndex,
                  value: { ...value, state: 'quarantined' },
                });
              }
            : undefined;
        findings.push(
          finding(
            'sqlite',
            {
              code:
                value.state === 'ambiguous'
                  ? 'AMBIGUOUS_CREW_IDENTITY'
                  : 'UNRESOLVED_CREW_IDENTITY',
              severity: 'warning',
              title: 'Crew member identity is unresolved',
              observed: `Member ${key}: ${value.state} identity, member ${member?.state ?? 'missing'}`,
              expected: 'A settled crew member identity',
              impact: 'The unresolved identity can restrict native owner operations',
              repair,
            },
            runId,
            key,
          ),
        );
      }
      const unknownNativeDispatches = new Set<string>();
      for (const { runId, key, value } of launches) {
        if (value.state !== 'unknown') continue;
        unknownNativeDispatches.add(
          JSON.stringify([runId, `${value.memberId}:${value.generation}`]),
        );
        findings.push(
          finding(
            'sqlite',
            {
              code: 'UNKNOWN_LAUNCH_DISPATCH',
              severity: 'warning',
              title: 'Crew launch dispatch is unknown',
              observed: `Run ${runId}, member ${value.memberId}: launch result unknown`,
              expected: 'A confirmed launch result',
              impact: 'Automatic dispatch can be held pending reconciliation',
            },
            runId,
            key,
          ),
        );
      }
      for (const records of recoveryJournal) {
        const runId = records[0]?.crewRunId;
        if (!runId) continue;
        for (const key of unknownRecoveryDispatches(records, now.getTime())) {
          const dispatchKey = key.replace(/:settled$/, '');
          if (unknownNativeDispatches.has(JSON.stringify([runId, dispatchKey]))) continue;
          findings.push(
            finding(
              'sqlite',
              {
                code: 'UNKNOWN_RECOVERY_DISPATCH',
                severity: 'warning',
                title: 'Crew recovery dispatch is unknown',
                observed: `Run ${runId}, dispatch ${key}: launch result unknown`,
                expected: 'A matched recovery dispatch with a confirmed launch result',
                impact: 'Automatic dispatch can be held pending reconciliation',
              },
              runId,
              key,
            ),
          );
        }
      }
      const runById = new Map(runs.map((run) => [run.id, run]));
      for (const { id, crewRunId, holderActorId, path } of reservations) {
        const run = crewRunId ? runById.get(crewRunId) : undefined;
        const member = this.store.getCrewMember(tenantId, holderActorId);
        if (!(run && terminalRuns.has(run.state)) && !terminalMember(member)) continue;
        findings.push(
          finding(
            'sqlite',
            {
              code: 'ORPHANED_FILE_RESERVATION',
              severity: 'warning',
              title: 'Orphaned file reservation',
              observed: `${path} is held (run ${run?.state ?? 'unassigned'}, holder ${member?.state ?? 'unavailable'})`,
              expected: 'File reservations are released when the run or holder finishes',
              impact: 'Other actors can be prevented from reserving this file',
              repair: () => this.store.releaseReservation(id, now.toISOString()),
            },
            id,
          ),
        );
      }
    }
    if (scopes.includes('pool')) {
      for (const session of sessions) {
        if (session.status === 'active' && Date.parse(session.expiresAt) > now.getTime()) continue;
        findings.push(
          finding(
            'pool',
            {
              code: 'STALE_CONTRIBUTOR_SESSION',
              severity: 'warning',
              title: 'Contributor session is unavailable',
              observed: `Session ${session.sessionId} is ${session.status} with expiry ${session.expiresAt}`,
              expected: 'An active session with an unexpired lease',
              impact:
                'Assigned work can be delayed until the contributor reconnects or is recovered',
            },
            session.sessionId,
          ),
        );
      }
      for (const quota of quotas) {
        if (quota.state === 'ok') continue;
        findings.push(
          finding(
            'pool',
            {
              code: 'CONTRIBUTOR_QUOTA_WINDOW',
              severity: 'warning',
              title: 'Contributor quota limits are active',
              observed: `${quota.nodeId}/${quota.provider} is ${quota.state} (reset ${quota.resetsAt ?? 'unknown'})`,
              expected: 'Provider quota state is ok',
              impact: 'Contributor work can be delayed until the quota window resets',
            },
            quota.nodeId,
            quota.provider,
          ),
        );
      }
    }
    return {
      state: {
        runs,
        members,
        reservations,
        identities,
        launches,
        recoveryJournal,
        attributable,
        sessions,
        quotas,
        threadEvidence,
      },
      findings,
    };
  }

  private inspectRepo(repoPath?: string) {
    const state: { repo?: string; configHash?: string; charterHash?: string } = {};
    const findings: Finding[] = [];
    let blocked = false;
    const issue = (subject: string, error: unknown, incomplete: boolean) => {
      blocked ||= incomplete;
      findings.push(
        finding(
          'repo',
          {
            code: incomplete ? 'REPO_CHECK_BLOCKED' : 'INVALID_REPO_CONFIG',
            severity: 'error',
            title: `Could not validate ${subject}`,
            observed: error instanceof PostboxError ? error.message : `${subject} is inaccessible`,
            expected: 'Readable repository configuration files within a permitted repository',
            impact: 'Crew configuration and charter readiness cannot be verified',
          },
          subject,
        ),
      );
    };
    let repo: string;
    try {
      if (repoPath === undefined)
        throw new PostboxError('INVALID_BODY', 'repoPath is required for the repo scope');
      repo = canonicalizeRepoPath(repoPath, this.repoRoots, this.config.authMode === 'multi');
      if (!withVerifiedEntry(repo, true, () => true))
        throw new PostboxError('INVALID_BODY', 'repoPath does not exist');
      state.repo = repo;
    } catch (error) {
      issue('repoPath', error, true);
      return { state, findings, blocked };
    }

    const postbox = join(repo, '.postbox');
    let hasPostbox: boolean;
    try {
      hasPostbox = withVerifiedEntry(postbox, true, () => true) === true;
    } catch (error) {
      issue('.postbox', error, !(error instanceof PostboxError));
      return { state, findings, blocked };
    }

    let stacks: string[] | undefined;
    try {
      if (hasPostbox) {
        const path = join(postbox, 'crew.yaml');
        const limit = Math.min(maxRepoFileBytes, this.config.crewFileMaxBytes);
        const raw = withVerifiedEntry(path, false, (fd, size) => readBounded(fd, size, limit));
        if (raw) {
          state.configHash = hash(raw);
          let parsed: unknown;
          try {
            parsed = parseYaml(new TextDecoder('utf-8', { fatal: true }).decode(raw), {
              maxAliasCount: 0,
            });
          } catch {
            throw new PostboxError('INVALID_BODY', 'invalid UTF-8 YAML in .postbox/crew.yaml');
          }
          stacks = validateCrewFileConfig(parsed).stacks;
        }
      }
    } catch (error) {
      issue('.postbox/crew.yaml', error, !(error instanceof PostboxError));
    }
    try {
      // The charter compiler also verifies the directory and Markdown entries
      // before reading their content, then enforces the compiled size limit.
      if (hasPostbox) withVerifiedEntry(join(postbox, 'charter'), true, () => true);
      state.charterHash = compileCharter(repo, stacks).charterSha256;
    } catch (error) {
      const incomplete =
        !(error instanceof PostboxError) ||
        error.message.includes('could not read project charter');
      issue('.postbox/charter', error, incomplete);
    }
    return { state, findings, blocked };
  }
}

async function inspectHost(enabled: boolean): Promise<{
  tools: ContextToolStatus[];
  findings: Finding[];
  processMemory: ProcessMemorySummary | null;
  blocked: boolean;
}> {
  const tools: ContextToolStatus[] = [];
  const findings: Finding[] = [];
  if (!enabled) return { tools, findings, processMemory: null, blocked: false };
  try {
    const [executablePaths, memoryMb] = await Promise.all([
      Promise.all(contextToolNames.map((name) => findExecutable(name))),
      readAvailableMemoryMb(),
    ]);
    for (const [index, name] of contextToolNames.entries()) {
      const executablePath = executablePaths[index] ?? null;
      const required = name === 'git';
      tools.push({ name, required, executablePath, available: executablePath !== null });
      if (executablePath === null)
        findings.push(
          finding(
            'host',
            {
              code: 'MISSING_CONTEXT_TOOL',
              severity: required ? 'error' : 'info',
              title: `${name} is unavailable`,
              observed: `No executable ${name} on PATH`,
              expected: `${name} available on PATH`,
              impact: required
                ? 'Git-based crew operations cannot run'
                : 'Related context tooling is unavailable',
            },
            name,
          ),
        );
    }
    if (!Number.isSafeInteger(memoryMb) || memoryMb < 0)
      throw new Error('Memory probe returned an invalid result');
    const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
    const processMemory = {
      rssBytes: rss,
      heapTotalBytes: heapTotal,
      heapUsedBytes: heapUsed,
      externalBytes: external,
      arrayBuffersBytes: arrayBuffers,
      availableHostMb: memoryMb,
    };
    return { tools, findings, processMemory, blocked: false };
  } catch {
    findings.push(
      finding('host', {
        code: 'HOST_CHECK_BLOCKED',
        severity: 'error',
        title: 'Host inventory could not be inspected',
        observed: 'A required host probe failed',
        expected: 'Readable host memory and executable inventory',
        impact: 'Host readiness cannot be verified',
      }),
    );
    return { tools, findings, processMemory: null, blocked: true };
  }
}
