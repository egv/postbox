import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  MissionControlBoardParams,
  MissionControlQuerySchema,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  CROSS_CREW_SUMMARY_LIMITS,
  CrossCrewDependencyGroupSchema,
  CrossCrewSummarySchema,
  IssueMetadataSchema,
  ISSUE_METADATA_LIMITS,
  isValidVerificationWaitDiagnostic,
  type CrewBoardResponse,
  type CrossCrewPeerDisplay,
  type CrossCrewSummary,
  type IssueMetadataPreview,
  type VerificationWaitDiagnostic,
  type WaitDiagnostic,
} from '../../contracts/mission-control';
import { PostboxError } from '../../domain/errors';
import { newCorrelationId } from '../../domain/ids';
import { MAX_RECENT_STEPS } from '../../domain/step-telemetry';
import { DEFAULT_TENANT, type CrewRun } from '../../domain/types';
import type {
  ContributorPoolNodeView,
  SanitizedStepCategory,
  SlotProgressPulse,
} from '../../domain/wave1-types';
import type { Services } from '../../services/container';
import { deriveRunTitle } from '../../services/crew';
import { resolveAuth } from '../auth';
import type { PortalSessionGuard } from './factory-portal';
import { FACTORY_PORTAL_IDENTITY_HTML, factoryPortalViewFragments } from './factory-portal-views';
import { applyPrivateNoStoreHeaders } from './portal-http';
import { applyPortalDocumentHeaders, buildPortalDocument } from './portal-shell';

const WEB_PATH = '/mission-control';
const DAY_MS = 24 * 60 * 60 * 1000;
const runIdPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const projectQuery = Type.Object({ projectPath: MissionControlQuerySchema.properties.projectPath });
const dataQuery = Type.Object({
  ...projectQuery.properties,
  history: Type.Optional(Type.Boolean()),
});
const portalAccess = Type.Union([
  Type.Literal('signed-out'),
  Type.Literal('restricted'),
  Type.Literal('observer'),
]);
const response = Type.Object({
  ...MissionControlSnapshotSchema.properties,
  portalAccess: Type.Optional(portalAccess),
  history: Type.Array(Type.Pick(RunBoardProjectionSchema, ['runId', 'title', 'state'])),
});

type DisplayLabel = (value: string | null, maxLength: number) => string | undefined;
type Audience = {
  tenantId: string;
  scopes?: ReadonlySet<string>;
  label?: DisplayLabel;
  portalAccess?: Static<typeof portalAccess>;
};

/** Use only bounded display labels from the authorized projection. */
function scopedLabels(services: Services): DisplayLabel {
  return filteredDisplayText(services, /^[\p{L}\p{N}][\p{L}\p{N} .,'_:/#-]*$/u);
}

/** Issue text is rendered as text nodes and can include punctuation and paragraphs. */
function cachedIssueProse(services: Services): DisplayLabel {
  return filteredDisplayText(services, /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\t\r\n]*$/u);
}

function filteredDisplayText(services: Services, allowedCharacters: RegExp): DisplayLabel {
  const credentialHashes = new Set(
    services.config.shared?.credentials.map(({ tokenHash }) => tokenHash),
  );
  return (value, maxLength) => {
    const label = value?.trim();
    if (
      !label ||
      label.length > maxLength ||
      !allowedCharacters.test(label) ||
      /<\/?[a-z][^>]*>/i.test(label) ||
      /(?:^|[\s("'`=:/\[{])(?:[a-z]:[\\/]|~?[\\/]|\.\.[\\/])|[\\/]\.\.(?:[\\/]|$)/i.test(label) ||
      /\b(?:token|api[_-]?key|[a-z][\w-]*(?:token|api[_-]?key)[\w-]*)\s*[:=]/i.test(label) ||
      /[a-z\d_-]{24,}|\b(?:bearer|password|secret|credential)\b|\b(?:tok_|github_pat_|sk-|gh[pousr]_)[\w-]+/i.test(
        label,
      )
    )
      return undefined;
    if (
      credentialHashes.size &&
      (label.match(/[a-z\d_.-]+/gi) ?? []).some((word) =>
        credentialHashes.has(createHash('sha256').update(word).digest('hex')),
      )
    )
      return undefined;
    return label;
  };
}

async function audience(
  services: Services,
  request: FastifyRequest,
  portal?: PortalSessionGuard,
): Promise<Audience> {
  const authorization = request.headers.authorization;
  if (services.config.listenerProfile === 'shared') {
    const { shared, store } = services;
    if (!shared) throw new PostboxError('INTERNAL', 'shared service is unavailable');
    if (authorization !== undefined) {
      return {
        ...shared.missionControlAccess(
          authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined,
        ),
        label: scopedLabels(services),
      };
    }
    // A portal login grants only the sanitized web projection, never /v1 operator actions.
    let access: Audience['portalAccess'] = portal ? 'signed-out' : undefined;
    if (portal && request.headers.cookie) {
      try {
        const { session } = await portal.requireSession(request);
        if (session.role === 'operator') {
          return {
            tenantId: shared.tenantId,
            scopes: new Set(session.authorizedScopeIds),
            label: scopedLabels(services),
            portalAccess: 'observer',
          };
        }
        access = 'restricted';
      } catch (error) {
        // Expired or revoked sessions retain only the anonymous projection.
        if (
          !(error instanceof PostboxError) ||
          !['UNAUTHENTICATED', 'FORBIDDEN'].includes(error.code)
        )
          throw error;
      }
    }
    return {
      ...(access ? { portalAccess: access } : {}),
      tenantId: shared.tenantId,
      scopes: new Set(
        (services.config.missionControlPublicScopes ?? []).filter(
          (scopeId) => store.getSharedScope(shared.tenantId, scopeId)?.enabled,
        ),
      ),
    };
  }
  return {
    tenantId:
      authorization === undefined ? DEFAULT_TENANT : resolveAuth(services, request).tenantId,
    ...(authorization !== undefined && services.config.authMode === 'multi'
      ? { label: scopedLabels(services) }
      : {}),
  };
}

function visibleRun(
  services: Services,
  viewer: Audience,
  run: CrewRun,
  projectPath?: string,
): boolean {
  if (run.tenantId !== viewer.tenantId || !runIdPattern.test(run.id)) return false;
  if (!viewer.scopes) {
    return !projectPath || resolve(projectPath) === resolve(run.workingContext.repoPath);
  }
  const shared = services.store.getSharedRun(viewer.tenantId, run.id);
  if (
    shared?.tenantId !== viewer.tenantId ||
    shared.runId !== run.id ||
    !viewer.scopes.has(shared.scopeId)
  )
    return false;
  const scope = services.store.getSharedScope(viewer.tenantId, shared.scopeId);
  return (
    scope?.tenantId === viewer.tenantId &&
    scope.scopeId === shared.scopeId &&
    scope.enabled &&
    (!projectPath ||
      projectPath === `${scope.owner}/${scope.repository}` ||
      projectPath === `shared:${scope.repositoryId}` ||
      projectPath === run.workingContext.repoPath)
  );
}

function historyRows(services: Services, viewer: Audience, projectPath?: string) {
  const cutoff = services.clock.now().getTime() - DAY_MS;
  return services.store
    .listCrewRuns(viewer.tenantId)
    .filter((run) => {
      const archived =
        (run.state === 'failed' &&
          (run.summary?.acknowledged === true ||
            typeof run.summary?.acknowledgedAt === 'string')) ||
        ((run.state === 'done' || run.state === 'stopped') && Date.parse(run.updatedAt) < cutoff);
      return archived && visibleRun(services, viewer, run, projectPath);
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .map((run) => ({
      runId: run.id,
      title: viewer.label?.(deriveRunTitle(run.brief, run.id), 160) ?? runLabel(run.id),
      state: run.state,
    }));
}

const runLabel = (id: string) => `Run ${id.slice(-8)}`;
const alias = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 8);
const crossCrewPathPattern =
  /^(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*(?![\s\S])/;
const crossCrewSensitivePattern =
  /[a-z\d_-]{24,}|bearer|password|secret|credential|api[_-]?key|access[_-]?token|auth[_-]?token|tok_|gh[pousr]_|github_pat_|(?:^|[.:/_-])sk-|xox[baprs]-|(?:akia|asia)[a-z0-9]{16}/i;
const crossCrewPrivatePathPattern =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.ssh|\.aws|\.npmrc|\.netrc|id_rsa|id_ed25519)(?:\/|$)|\.(?:pem|p12|pfx|key)$/i;
const roleLabel = (role: string) =>
  ['planner', 'worker', 'reviewer', 'qa'].includes(role) ? role : 'contributor';
const phases = {
  idle: 'Idle',
  reading: 'Reading task',
  editing: 'Editing task',
  testing: 'Running tests',
  reviewing: 'Reviewing work',
  pushing: 'Publishing changes',
} satisfies Record<SlotProgressPulse['phase'], string>;
const stepLabels: Record<SanitizedStepCategory, readonly [string, ...string[]]> = {
  reading: ['Reading files', 'Running a command'],
  searching: ['Searching files', 'Searching the web'],
  editing: ['Editing files'],
  testing: ['Running checks', 'Running vitest', 'Running pytest', 'Running Jest'],
  git: ['Running git', 'Inspecting git diff', 'Pushing changes'],
  subagent: ['Subagent active', 'Subagent finished'],
  reviewing: ['Reviewing changes'],
  thinking: ['Working'],
};

function timestamp(value: string | null): string | null {
  const time = value === null ? NaN : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function publicPulse(pulse: SlotProgressPulse, label?: DisplayLabel): SlotProgressPulse {
  // Anonymous viewers get a fixed vocabulary rather than worker prose.
  const testKind =
    pulse.phase === 'testing'
      ? /^Running (unit|integration|contract|smoke|end-to-end) tests$/i.exec(
          pulse.summary ?? '',
        )?.[1]
      : undefined;
  const recentSteps = pulse.recentSteps
    ?.slice(-MAX_RECENT_STEPS)
    .flatMap(({ index, category, label, startedAt, durationMs }) => {
      const start = timestamp(startedAt);
      if (!start || !Object.hasOwn(stepLabels, category)) return [];
      const labels = stepLabels[category];
      return [
        {
          index,
          category,
          label: labels.includes(label) ? label : labels[0],
          startedAt: start,
          durationMs,
        },
      ];
    });
  return {
    phase: pulse.phase,
    summary:
      label?.(pulse.summary, 120) ??
      (testKind ? `Running ${testKind.toLowerCase()} tests` : phases[pulse.phase]),
    lastProgressAt: timestamp(pulse.lastProgressAt),
    silentSeconds: pulse.silentSeconds,
    isSilent: pulse.isSilent,
    waitReason: pulse.waitReason,
    ...(recentSteps && { recentSteps }),
    ...(pulse.stepCount !== undefined && { stepCount: pulse.stepCount }),
    ...(pulse.activeSubagents !== undefined && { activeSubagents: pulse.activeSubagents }),
    ...(pulse.tokenUsage !== undefined && { tokenUsage: pulse.tokenUsage }),
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Cache prose has its own allowlist; it never becomes the authored run title. */
function publicIssueMetadata(
  value: unknown,
  issueNumber: number | null,
  issueUrl: string | null,
  label: DisplayLabel,
): IssueMetadataPreview | undefined {
  if (
    !record(value) ||
    !issueUrl ||
    value.issueNumber !== issueNumber ||
    value.htmlUrl !== issueUrl ||
    typeof value.fetchedAt !== 'string'
  )
    return undefined;
  const text = (value: unknown, length: number) =>
    typeof value === 'string' ? label(value, length) : undefined;
  const preview = {
    issueNumber,
    title: text(value.title, ISSUE_METADATA_LIMITS.titleLength) ?? `Issue #${issueNumber}`,
    state: value.state,
    htmlUrl: issueUrl,
    labels: Array.isArray(value.labels)
      ? [
          ...new Set(
            value.labels.flatMap((item) => text(item, ISSUE_METADATA_LIMITS.labelLength) ?? []),
          ),
        ].slice(0, ISSUE_METADATA_LIMITS.labels)
      : [],
    bodyExcerpt: text(value.bodyExcerpt, ISSUE_METADATA_LIMITS.bodyExcerptLength) ?? '',
    fetchedAt: timestamp(value.fetchedAt),
  };
  return Value.Check(IssueMetadataSchema, preview) ? preview : undefined;
}

function githubLinks(
  github: CrewBoardResponse['github'],
  cacheLabel: DisplayLabel,
): CrewBoardResponse['github'] {
  const repo = github?.repo;
  if (
    !repo ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) ||
    /\/(?:\.|\.\.)$/.test(repo)
  )
    return null;
  const link = (kind: 'issues' | 'pull', number: number | null) =>
    number !== null && Number.isSafeInteger(number) && number > 0
      ? `https://github.com/${repo}/${kind}/${number}`
      : null;
  const issueUrl = link('issues', github.issueNumber);
  const issueMetadata = publicIssueMetadata(
    github.issueMetadata,
    github.issueNumber,
    issueUrl,
    cacheLabel,
  );
  return {
    repo,
    issueNumber: github.issueNumber,
    issueUrl,
    prNumber: github.prNumber,
    prUrl: link('pull', github.prNumber),
    ...(issueMetadata && { issueMetadata }),
  };
}

function webDisclosure(services: Services, viewer: Audience, projectPath?: string) {
  // Public scope access permits sanitized issue cache text, not authored run/ledger prose.
  const cacheLabel = cachedIssueProse(services);
  return {
    cacheLabel,
    peerDisplay(runId: string, peerId: unknown, value: unknown): CrossCrewPeerDisplay | undefined {
      if (typeof peerId !== 'string' || peerId === runId || !record(value)) return undefined;
      const peer = services.store.getCrewRun(viewer.tenantId, peerId);
      if (!peer || !visibleRun(services, viewer, peer, projectPath)) return undefined;
      const current = services.store.getSharedRun(viewer.tenantId, runId);
      const shared = services.store.getSharedRun(viewer.tenantId, peerId);
      if (
        current?.tenantId !== viewer.tenantId ||
        current.runId !== runId ||
        shared?.tenantId !== viewer.tenantId ||
        shared.runId !== peerId ||
        shared.scopeId !== current.scopeId
      )
        return undefined;
      const scope = services.store.getSharedScope(viewer.tenantId, shared.scopeId);
      const issueNumber = shared.projection?.parentIssueNumber;
      if (
        scope?.tenantId !== viewer.tenantId ||
        scope.scopeId !== shared.scopeId ||
        !scope.enabled ||
        !Number.isSafeInteger(issueNumber) ||
        !issueNumber ||
        issueNumber < 1 ||
        value.repo !== `${scope.owner}/${scope.repository}` ||
        value.issueNumber !== issueNumber
      )
        return undefined;
      const github = githubLinks(
        {
          repo: value.repo,
          issueNumber,
          issueUrl: null,
          prNumber: null,
          prUrl: null,
        },
        cacheLabel,
      );
      if (!github?.repo || !github.issueUrl) return undefined;
      const issueMetadata = publicIssueMetadata(
        value.issueMetadata,
        issueNumber,
        github.issueUrl,
        cacheLabel,
      );
      return {
        runId: peerId,
        repo: github.repo,
        issueNumber,
        issueUrl: github.issueUrl,
        ...(issueMetadata && { issueMetadata }),
      };
    },
  };
}
type WebDisclosure = ReturnType<typeof webDisclosure>;

const waitLabels: Record<WaitDiagnostic['code'], string> = {
  none: 'Ready',
  waiting_on_planner: 'Waiting for the plan',
  waiting_on_github_author: 'Waiting for author input',
  waiting_on_supervisor: 'Waiting for technical coordination',
  input_deferred: 'Reminder deferred by supervisor',
  input_overdue: 'Reminder attempts exhausted',
  waiting_on_operator_triage: 'Waiting for triage',
  waiting_on_dependencies: 'Waiting for prerequisites',
  waiting_on_peer_pact: 'Waiting for a peer pact',
  waiting_on_peer_run: 'Waiting for a peer run',
  waiting_on_worker_slot: 'Waiting for a worker',
  waiting_on_reviewer_slot: 'Waiting for a reviewer',
  waiting_on_qa_slot: 'Waiting for checks',
  quota_hibernating: 'Waiting for provider quota',
  memory_pressure: 'Waiting for host memory',
  integration_conflict: 'Integration conflict',
  silent_member: 'Contributor is silent',
  waiting_dependencies: 'Waiting for prerequisites',
  rework_affinity_hold: 'Waiting for the previous worker',
  run_parallel_cap: 'Project worker slots are busy',
  global_member_cap: 'Global member slots are busy',
  low_host_memory: 'Waiting for host memory',
  provider_quota_hold: 'Waiting for provider quota',
  awaiting_owner_input: 'Waiting for author input',
};

function projectVerificationWait(value: unknown): VerificationWaitDiagnostic | undefined {
  if (!isValidVerificationWaitDiagnostic(value)) return undefined;
  const projected: VerificationWaitDiagnostic = {
    stage: value.stage,
    capability: value.capability,
    reason: value.reason,
    attention: value.attention,
    needsTriage: value.needsTriage,
    escalation: value.escalation,
    nextAction: value.nextAction,
  };
  if (value.ageSeconds !== undefined) projected.ageSeconds = value.ageSeconds;
  if (value.replacementsUsed !== undefined) projected.replacementsUsed = value.replacementsUsed;
  if (value.maxReplacements !== undefined) projected.maxReplacements = value.maxReplacements;
  return projected;
}

/** Sanitize a wait diagnostic for public projection, withholding invalid verificationWait data. */
export function sanitizePublicWaitDiagnostic(
  wait: WaitDiagnostic,
  labels: ReadonlyMap<string, string> = new Map(),
): WaitDiagnostic {
  return publicWait(wait, labels);
}

function publicWait(wait: WaitDiagnostic, labels: ReadonlyMap<string, string>): WaitDiagnostic {
  const verificationWait = projectVerificationWait(wait.verificationWait);
  return {
    code: wait.code,
    detail: waitLabels[wait.code],
    ...(wait.dependencyIds ? { dependencyIds: safeTasks(wait.dependencyIds, labels) } : {}),
    ...(wait.remainingSeconds === undefined ? {} : { remainingSeconds: wait.remainingSeconds }),
    ...(verificationWait ? { verificationWait } : {}),
  };
}

const taskLabels = (board: CrewBoardResponse) =>
  new Map(board.tasks.map(({ taskId }, index) => [taskId, `task-${index + 1}`]));
const safeTasks = (ids: string[], labels: ReadonlyMap<string, string>) =>
  ids.flatMap((id) => {
    const label = labels.get(id);
    return label ? [label] : [];
  });

/** Keep ledger prose/IDs private; disclose cached peer metadata only after visibility checks. */
function publicCrossCrewSummary(
  value: unknown,
  runId: string,
  disclosure: WebDisclosure,
  label?: DisplayLabel,
): CrossCrewSummary | undefined {
  if (!record(value)) return undefined;
  const entries = (items: unknown) =>
    Array.isArray(items) ? items.filter(record).slice(0, CROSS_CREW_SUMMARY_LIMITS.entries) : [];
  const peers = new Map<string, string>();
  const peer = (id: unknown) => {
    if (typeof id !== 'string' || !id || id.length > CROSS_CREW_SUMMARY_LIMITS.identifierLength)
      return undefined;
    if (!peers.has(id)) peers.set(id, `peer-${peers.size + 1}`);
    return peers.get(id);
  };
  const validTime = (time: unknown) =>
    typeof time === 'string' && time.length === 24 && timestamp(time) === time;
  const safePath = (path: unknown): path is string => {
    if (
      typeof path !== 'string' ||
      !label ||
      path.length > CROSS_CREW_SUMMARY_LIMITS.pathLength ||
      !crossCrewPathPattern.test(path) ||
      crossCrewSensitivePattern.test(path) ||
      crossCrewPrivatePathPattern.test(path) ||
      label(path, CROSS_CREW_SUMMARY_LIMITS.pathLength) !== path
    )
      return false;
    // Apply credential-aware label checks to filename stems as well as the full path.
    return path
      .split(/[/.]/)
      .every((part) => !part || label(part, CROSS_CREW_SUMMARY_LIMITS.pathLength) === part);
  };
  const summary: CrossCrewSummary = { pacts: [], dependencies: [], conflictWarnings: [] };
  const display = (row: Record<string, unknown>) => {
    const peerDisplay = disclosure.peerDisplay(runId, row.peerRunId, row.peerDisplay);
    return peerDisplay ? { peerDisplay } : {};
  };
  for (const pact of entries(value.pacts)) {
    const entry = {
      pactId: `pact-${summary.pacts.length + 1}`,
      kind: pact.kind,
      state: pact.state,
      round: pact.round,
      peerRunId: peer(pact.peerRunId),
      expiresAt: pact.expiresAt,
      ...display(pact),
    };
    if (
      validTime(entry.expiresAt) &&
      Value.Check(CrossCrewSummarySchema.properties.pacts.items, entry)
    )
      summary.pacts.push(entry);
  }
  for (const dependency of entries(value.dependencies)) {
    const entry = {
      depId: `dependency-${summary.dependencies.length + 1}`,
      direction: dependency.direction,
      peerRunId: peer(dependency.peerRunId),
      gitMode: dependency.gitMode,
      state: dependency.state,
      ...display(dependency),
    };
    if (Value.Check(CrossCrewSummarySchema.properties.dependencies.items, entry))
      summary.dependencies.push(entry);
  }
  for (const warning of entries(value.conflictWarnings)) {
    if (!Array.isArray(warning.paths) || !validTime(warning.reportedAt)) continue;
    const entry = {
      peerRunId: peer(warning.peerRunId),
      paths: [...new Set(warning.paths.filter(safePath))]
        .sort()
        .slice(0, CROSS_CREW_SUMMARY_LIMITS.paths),
      reportedAt: warning.reportedAt,
      ...display(warning),
    };
    if (Value.Check(CrossCrewSummarySchema.properties.conflictWarnings.items, entry))
      summary.conflictWarnings.push(entry);
  }
  if (Array.isArray(value.dependencyGroups)) {
    summary.dependencyGroups = [];
    // Keep service aggregation intact and reuse legacy peer aliases before adding new peers.
    for (const group of entries(value.dependencyGroups)) {
      const entry = {
        peerRunId: peer(group.peerRunId),
        direction: group.direction,
        gitMode: group.gitMode,
        state: group.state,
        dependentTaskCount: group.dependentTaskCount,
        runWideDependencyCount: group.runWideDependencyCount,
        ...display(group),
      };
      if (Value.Check(CrossCrewDependencyGroupSchema, entry)) summary.dependencyGroups.push(entry);
    }
  }
  return summary.pacts.length ||
    summary.dependencies.length ||
    summary.dependencyGroups?.length ||
    summary.conflictWarnings.length
    ? summary
    : undefined;
}

function publicBoard(
  board: CrewBoardResponse,
  disclosure: WebDisclosure,
  label?: DisplayLabel,
  labels = taskLabels(board),
): CrewBoardResponse {
  const github = githubLinks(board.github, disclosure.cacheLabel);
  const crossCrew = publicCrossCrewSummary(board.crossCrew, board.runId, disclosure, label);
  const terminal = board.state === 'stopped' ? board.terminal : undefined;
  return {
    runId: board.runId,
    sourceKind: board.sourceKind,
    title:
      label?.(board.title, 160) ??
      (github?.issueNumber ? `Issue #${github.issueNumber}` : runLabel(board.runId)),
    brief: '',
    state: board.state,
    ...(terminal && {
      terminal: {
        kind: terminal.kind,
        reason:
          terminal.reason === 'cancelled'
            ? 'cancelled'
            : (label?.(terminal.reason, 240) ?? (terminal.reason ? 'Stop reason withheld' : null)),
        at: timestamp(terminal.at) ?? timestamp(board.updatedAt) ?? '',
        timestampSource: terminal.timestampSource,
      },
    }),
    bucket: board.bucket,
    stage: board.stage,
    ownerNeeded: board.ownerNeeded,
    attention: board.attention,
    waitReason: board.waitReason,
    ...(board.waitDiagnostic ? { waitDiagnostic: publicWait(board.waitDiagnostic, labels) } : {}),
    currentWave: board.currentWave,
    totalWaves: board.totalWaves,
    horizon: board.horizon,
    counts: board.counts,
    github,
    tasks: board.tasks.map((task, index) => ({
      taskId: `task-${index + 1}`,
      title: label?.(task.title, 160) ?? `Task ${index + 1}`,
      description: '',
      stage: task.stage,
      ...(task.displayState && { displayState: task.displayState }),
      state: [
        'needs_human',
        'ready',
        'blocked',
        'claimed',
        'in_progress',
        'completed',
        'failed',
      ].includes(task.state)
        ? task.state
        : 'unknown',
      waveIndex: task.waveIndex,
      dependsOn: safeTasks(task.dependsOn, labels),
      role: task.role ? roleLabel(task.role) : null,
      attempt: task.attempt,
      maxAttempts: task.maxAttempts,
      ownerNeeded: task.ownerNeeded,
      attention: task.attention,
      waitReason: task.waitReason,
      ...(task.waitDiagnostic ? { waitDiagnostic: publicWait(task.waitDiagnostic, labels) } : {}),
      assignee: task.assignee
        ? {
            actorId: alias(task.assignee.actorId),
            githubLogin: null,
            provider: null,
            memberState: task.assignee.memberState,
            pulse: task.assignee.pulse ? publicPulse(task.assignee.pulse, label) : null,
          }
        : null,
      ...(label && task.failureReason ? { failureReason: task.failureReason } : {}),
      findingsSummary: task.findingsSummary,
      decisionsCount: task.decisionsCount,
      reviewedSha: null,
      integratedSha: null,
      updatedAt: timestamp(task.updatedAt) ?? '',
    })),
    activeMembersCount: board.activeMembersCount,
    historicalMembersCount: board.historicalMembersCount,
    ...(board.tokenUsage !== undefined && { tokenUsage: board.tokenUsage }),
    ...(crossCrew && { crossCrew }),
    charterSha256: null,
    createdAt: timestamp(board.createdAt) ?? '',
    updatedAt: timestamp(board.updatedAt) ?? '',
  };
}

function publicNode(
  node: ContributorPoolNodeView,
  tasks: ReadonlyMap<string, ReadonlyMap<string, string>>,
  label?: DisplayLabel,
): ContributorPoolNodeView {
  const id = alias(node.nodeId);
  return {
    nodeId: id,
    userId: label?.(node.userId, 80) ?? `runner-${id}`,
    githubLogin: label?.(node.githubLogin, 39) ?? null,
    hostLabel:
      label?.(node.hostLabel, 80) ?? (node.hostLabel === 'BB' ? 'BB' : `Host ${id.slice(0, 4)}`),
    providers: node.providers,
    roles: [...new Set(node.roles.map(roleLabel))],
    busySlots: node.busySlots,
    maxSlots: node.maxSlots,
    ramAvailableMb: null,
    state: node.state,
    quotaStates: [],
    activeAssignments: node.activeAssignments
      .filter(({ runId }) => tasks.has(runId))
      .map((slot) => ({
        runId: slot.runId,
        taskId: slot.taskId ? (tasks.get(slot.runId)?.get(slot.taskId) ?? null) : null,
        role: roleLabel(slot.role),
        pulse: publicPulse(slot.pulse, label),
      })),
    lastHeartbeatAt: timestamp(node.lastHeartbeatAt) ?? '',
  };
}

function neverCache(reply: FastifyReply): FastifyReply {
  return applyPrivateNoStoreHeaders(reply, { nosniff: true });
}

export interface MissionControlPresentationOptions {
  /** Shared listener navigation is available even when portal sign-in is unconfigured. */
  portalEnabled?: boolean;
  /** Authentication-mode marker, separate from navigation availability. */
  portalAuthentication?: boolean;
}

export function registerMissionControlWebRoutes(
  app: FastifyInstance,
  services: Services,
  portal?: PortalSessionGuard,
  presentation: Pick<MissionControlPresentationOptions, 'portalEnabled'> = {},
): void {
  const page = buildMissionControlDocument({
    ...presentation,
    portalAuthentication: Boolean(portal),
  });
  const onRequest = (request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    request.correlationId = newCorrelationId();
    neverCache(reply);
    done();
  };
  app.get(WEB_PATH, { onRequest }, (_request, reply) =>
    applyPortalDocumentHeaders(reply, page).send(page.html),
  );

  app.get<{ Querystring: Static<typeof dataQuery> }>(
    `${WEB_PATH}/data`,
    {
      onRequest,
      schema: { querystring: dataQuery, response: { 200: response } },
    },
    async (request) => {
      const viewer = await audience(services, request, portal);
      const { projectPath, history } = request.query;
      const disclosure = webDisclosure(services, viewer, projectPath);
      const { buckets, attentionCounts, generatedAt, contributorPool } =
        services.missionControl.getNow(viewer.tenantId, { projectPath }, viewer.scopes);
      const views = new Map<string, ReadonlyMap<string, string>>();
      const boards = (items: CrewBoardResponse[]) =>
        items
          .filter(({ runId }) => {
            const run = services.store.getCrewRun(viewer.tenantId, runId);
            return !!run && visibleRun(services, viewer, run, projectPath);
          })
          .map((board) => {
            const labels = taskLabels(board);
            views.set(board.runId, labels);
            return publicBoard(board, disclosure, viewer.label, labels);
          });
      return {
        ...(viewer.portalAccess ? { portalAccess: viewer.portalAccess } : {}),
        generatedAt,
        attentionCounts,
        buckets: {
          needsAttention: boards(buckets.needsAttention),
          active: boards(buckets.active),
          recentCompleted: boards(buckets.recentCompleted),
          historyCount: buckets.historyCount,
        },
        contributorPool: contributorPool.map((node) => publicNode(node, views, viewer.label)),
        history: history ? historyRows(services, viewer, projectPath) : [],
      };
    },
  );

  app.get<{ Params: { id: string }; Querystring: Static<typeof projectQuery> }>(
    `${WEB_PATH}/runs/:id/board`,
    {
      onRequest,
      schema: {
        params: MissionControlBoardParams,
        querystring: projectQuery,
        response: { 200: RunBoardProjectionSchema },
      },
    },
    async (request) => {
      const viewer = await audience(services, request, portal);
      const run = services.store.getCrewRun(viewer.tenantId, request.params.id);
      if (!run || !visibleRun(services, viewer, run, request.query.projectPath))
        throw new PostboxError('NOT_FOUND', 'run not found');
      return publicBoard(
        services.missionControl.getBoard(viewer.tenantId, run.id, viewer.scopes),
        webDisclosure(services, viewer, request.query.projectPath),
        viewer.label,
      );
    },
  );
}

const css = `
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}
.mode-badge {
  font: 600 10.5px var(--mono);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  color: var(--blue);
}
.mode-badge[data-mode='operator'] {
  background: var(--green-soft);
  border-color: var(--green-line);
  color: var(--green);
}
.btn-amber { background: var(--amber-soft); border-color: var(--amber-line); color: var(--amber); }
.mc-progress { height: 2px; background: var(--border); overflow: hidden; }
.mc-progress-bar {
  height: 100%;
  width: 28%;
  background: linear-gradient(90deg, var(--accent), #5ea0ff);
  opacity: 0;
  transition: opacity 0.2s ease;
}
.mc-progress[data-busy='true'] .mc-progress-bar { opacity: 1; }
.pulse-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding: 8px 16px;
  background: var(--rail);
  border-bottom: 1px solid var(--border);
}
.pulse-label {
  font: 600 10.5px var(--mono);
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--muted);
}
.metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
}
.metric-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 12px;
}
.metric-chip[data-alert='true'] {
  border-color: var(--amber-line);
  background: var(--amber-soft);
  color: var(--amber);
}
.metric-chip dt { color: var(--muted); font-size: 11.5px; }
.metric-chip[data-alert='true'] dt { color: var(--amber); }
.metric-chip dd { margin: 0; font: 700 12px var(--mono); font-variant-numeric: tabular-nums; }
.auth-bar, .steer-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 9px 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.input {
  flex: 1;
  min-width: 180px;
  border: 1px solid var(--border-strong);
  background: var(--console);
  color: var(--text);
  border-radius: 7px;
  padding: 6px 10px;
  font-size: 12.5px;
}
.mc-body {
  flex: 1;
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr) 340px;
  min-height: calc(100vh - 102px);
}
.mc-rail {
  border-right: 1px solid var(--border);
  background: var(--rail);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  max-height: calc(100vh - 102px);
}
.rail-filter {
  flex: none; width: 100%; }
.mc-rail section h2, .mc-rail summary {
  font: 600 10.5px var(--mono);
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--muted);
  margin-bottom: 6px;
  padding: 2px 4px;
}
.run {
  width: 100%;
  text-align: left;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 8px;
  padding: 8px 9px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 4px;
}
.run:hover { background: var(--surface); border-color: var(--border); }
.run-select {
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.run-select:focus-visible, .issue-label a:focus-visible, .issue-preview-toggle:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 3px;
}
.issue-label { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 4px 6px; min-width: 0; max-width: 100%; }
.issue-link, .issue-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; font-size: 12px; color: var(--blue); }
.issue-preview-toggle { font: inherit; font-size: 11px; color: var(--text-2); background: var(--surface); border: 1px solid var(--border); border-radius: 4px; cursor: pointer; }
.issue-preview {
  flex-basis: 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.issue-preview[hidden] { display: none; }
.peer-identity { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 6px; }
.dependency-group { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
.run[aria-current='true'] {
  background: var(--accent-soft);
  border-color: var(--accent-line);
}
.run-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
}
.run-name {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.32;
  overflow-wrap: anywhere;
}
.run-sub {
  font: 500 10.5px var(--mono);
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 4px 7px;
}
.tag {
  font: 600 10px var(--mono);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  border-radius: 5px;
  padding: 2px 6px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  color: var(--text-2);
  flex: none;
}
.tag.amber {
  background: var(--amber-soft);
  border-color: var(--amber-line);
  color: var(--amber);
}
.tag.green {
  background: var(--green-soft);
  border-color: var(--green-line);
  color: var(--green);
}
.tag.blue {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--blue);
}
.mc-center {
  padding: 14px 16px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  max-height: calc(100vh - 102px);
}
.board-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.board-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
}
.board-title h2 { font-size: 16px; font-weight: 700; line-height: 1.3; }
.board-sub {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  font: 500 11.5px var(--mono);
  color: var(--muted);
}
.board-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.cross-crew-badges { display: flex; flex-wrap: wrap; gap: 4px; }
.cross-crew-badges .tag { max-width: 100%; overflow-wrap: anywhere; }
.cross-crew-details { display: grid; gap: 6px; padding: 10px 0; border-bottom: 1px solid var(--border); }
.cross-crew-details h3 { font: 600 12px var(--mono); color: var(--muted); }
.cross-crew-row { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.cross-crew-row.amber { color: var(--amber); }
.wave-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.wave-tab {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--muted);
  border-radius: 6px;
  padding: 4px 9px;
  font: 500 11px var(--mono);
}
.wave-tab[aria-selected='true'] {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--blue);
}
.wave {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  min-width: 0;
  gap: 8px;
}
.wave + .wave {
  margin-top: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.wave-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  font: 600 11px var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--blue);
}
.stages {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(154px, 1fr);
  gap: 9px;
  align-items: start;
  min-width: 0;
  overflow-x: auto;
  overscroll-behavior-x: contain;
}
.stage {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 9px;
  min-width: 0;
  min-height: 96px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.stage-done-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr));
  gap: 8px;
}
.stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border);
  font: 600 10.5px var(--mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.stage-head h4 { min-width: 0; overflow-wrap: anywhere; }
.stage-head > span { flex-shrink: 0; }
.card {
  width: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
  text-align: left;
  border: 1px solid var(--border-strong);
  background: var(--card);
  border-radius: 8px;
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  cursor: pointer;
  transition: border-color 0.14s ease;
}
.card .tag { max-width: 100%; }
.card:hover { border-color: var(--blue); }
.card[aria-selected='true'] {
  background: var(--card-sel);
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}
.card[data-attention='true'] {
  border-color: var(--amber-line);
  background: var(--amber-soft);
}
.card h4 {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.36;
  color: var(--text);
  overflow-wrap: anywhere;
}
.card-meta {
  font: 500 10.5px var(--mono);
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 4px 7px;
}
.pills { display: flex; flex-wrap: wrap; gap: 4px; }
.mc-inspector {
  border-left: 1px solid var(--border);
  background: var(--rail);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 11px;
  overflow-y: auto;
  max-height: calc(100vh - 102px);
}
.insp-kicker {
  font: 600 10px var(--mono);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--blue);
}
.insp-title {
  font-size: 14px;
  font-weight: 700;
  line-height: 1.36;
  overflow-wrap: anywhere;
}
.insp-box {
  border: 1px solid var(--border);
  background: var(--surface);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
}
.insp-box[data-alert='true'] {
  border-color: var(--amber-line);
  background: var(--amber-soft);
}
.insp-desc {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text-2);
  font-size: 12px;
  max-height: 190px;
  overflow-y: auto;
}
.step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.step-list li {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
  font: 500 11px var(--mono);
  padding: 5px 7px;
  border-radius: 6px;
  background: var(--card);
  border: 1px solid var(--border);
}
.step-category {
  color: var(--blue);
  text-transform: uppercase;
  font-size: 9.5px;
}
.step-label {
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.step-dur { color: var(--muted); font-size: 10px; }
.step-timeline { margin-top: 4px; color: var(--muted); font-size: 11.5px; }
.step-timeline ol { list-style: none; margin: 4px 0 0; padding: 0 0 0 8px; border-left: 1px solid var(--border); }
.step-timeline li { display: flex; flex-wrap: wrap; gap: 2px 6px; padding: 2px 0; overflow-wrap: anywhere; }
.alt-view {
  flex: 1;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.alt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}
.pool {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(275px, 1fr));
  gap: 12px;
}
.contributor {
  border: 1px solid var(--border);
  background: var(--surface);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.contributor[data-busy='true'] {
  border-color: var(--accent-line);
  background: var(--card);
}
.muted { color: var(--muted); font-size: 12px; }
.toast {
  font: 500 11.5px var(--mono);
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
}
@media (max-width: 1180px) {
  .mc-body { grid-template-columns: 240px minmax(0, 1fr); }
  .mc-inspector {
    grid-column: 1 / -1;
    border-left: 0;
    border-top: 1px solid var(--border);
    max-height: none;
  }
}
@media (max-width: 760px) {
  .mc-body { grid-template-columns: minmax(0, 1fr); }
  .mc-rail, .mc-center { max-height: none; border-right: 0; }
  .mc-rail { border-bottom: 1px solid var(--border); }
}
`;

const script = `
'use strict';
const hasWindow = typeof window !== 'undefined';
const byId = (id) => document.getElementById(id);
const el = (tagName, value, className) => {
  const node = document.createElement(tagName);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
};
const stages = [
  ['clarifying', 'Clarifying'],
  ['queued', 'Queued'],
  ['in_dev', 'In Dev'],
  ['in_review', 'Code Review'],
  ['in_qa', 'QA'],
  ['delivered', 'Delivered'],
];
const coreStageKeys = new Set(['queued', 'in_dev', 'in_review', 'delivered']);
const ulidRe = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const secretRe = /\\b(?:Bearer\\s+[A-Za-z0-9._~+/=-]{12,}|tok_[\\w-]{8,}|github_pat_[\\w-]{12,}|gh[pousr]_[\\w-]{12,}|sk-[\\w-]{12,}|AKIA[0-9A-Z]{16})\\b|:\\/\\/[^\\s:@/]+:[^\\s@/]+@/gi;
const scrub = (text) => String(text ?? '').replace(secretRe, (m) => (m.startsWith('://') ? '://[REDACTED]@' : '[REDACTED]'));

const base = '/mission-control';
const params = new URLSearchParams(location.search);
let selected = params.get('run');
let selectedTaskId = params.get('task');
let selectedWave = 'all';
let activeView = 'kanban';
let poolActiveOnly = true;
let runFilterText = '';
let defaultSelected = false;
let busy = false;
let queued = false;
let timer;
let operatorMode = false;
let operatorChecked = false;
let bearerToken = '';
let lastBoard = null;
let lastPaintedBoardSignature = null;
let lastRunDetail = null;
let lastSnapshot = null;
let poolTimelines = new Map();
let boardTimelines = new Map();
const waveScrollPositions = new Map();
const waveScrollers = new Map();
const displayFocusNodes = new Map();
const issuePreviews = new Map();
let previewSequence = 0;
let displayPaintDepth = 0;

function displayFocus(node, key, fallbackKey = key) {
  node.dataset.displayFocusKey = key;
  node.dataset.displayFocusFallbackKey = fallbackKey;
  displayFocusNodes.set(key, node);
  return node;
}
function preserveDisplayFocus(paint) {
  const active = document.activeElement;
  const key = active?.dataset?.displayFocusKey;
  const fallbackKey = active?.dataset?.displayFocusFallbackKey;
  const previewFor = (node) => issuePreviews.get(node?.closest?.('[data-issue-preview-key]')?.dataset?.issuePreviewKey);
  const previousPreview = previewFor(active);
  displayPaintDepth += 1;
  try { paint(); } finally { displayPaintDepth -= 1; }
  let replacement = key && displayFocusNodes.get(key);
  if ((!replacement || replacement.isConnected === false) && fallbackKey) {
    // A group can disappear into another state group for the same peer on a poll.
    replacement = [...displayFocusNodes.values()].find((node) =>
      node.isConnected !== false && node.dataset.displayFocusFallbackKey === fallbackKey);
    const survivingPreview = previewFor(replacement);
    // Run-link focus alone must not replace an existing pin with untouched preview defaults.
    const hasSourceDisclosure = previousPreview &&
      (previousPreview.open || previousPreview.pinned || previousPreview.focused || previousPreview.dismissed);
    if (hasSourceDisclosure && survivingPreview && survivingPreview !== previousPreview) {
      for (const field of ['open', 'pinned', 'dismissed', 'hovered', 'focused']) survivingPreview[field] = previousPreview[field];
      survivingPreview.paint();
    }
  }
  if (replacement && replacement !== active && replacement.isConnected !== false) replacement.focus?.({ preventScroll: true });
}
function dismissIssuePreviews() {
  for (const state of issuePreviews.values()) {
    state.open = false;
    state.pinned = false;
    state.dismissed = state.focused || state.hovered;
    state.paint();
  }
}
function pruneDisplayState() {
  for (const [key, node] of displayFocusNodes) {
    if (node.isConnected === false) displayFocusNodes.delete(key);
  }
  for (const [key, state] of issuePreviews) {
    if (state.root.isConnected === false) issuePreviews.delete(key);
  }
}
document.addEventListener?.('keydown', (event) => {
  if (event.key === 'Escape') dismissIssuePreviews();
});

// Every placement uses the same cached text and disclosure behavior. No preview fetches.
function issueLabel(identity, key, focusKey = key) {
  const number = identity?.issueNumber;
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const metadata = identity.issueMetadata?.issueNumber === number ? identity.issueMetadata : null;
  const title = metadata?.title ? scrub(metadata.title) : 'Title unavailable';
  const root = el('span', undefined, 'issue-label');
  root.dataset.issuePreviewKey = key;
  const url = identity.issueUrl;
  const safeUrl = typeof url === 'string' && /^https:\\/\\/github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+\\/issues\\/[1-9][0-9]*$/.test(url);
  const name = safeUrl ? link('#' + number + ' · ' + title, url) : el('span', '#' + number + ' · ' + title);
  name.className = safeUrl ? 'issue-link' : 'issue-name';
  if (safeUrl) displayFocus(name, key + ':issue', focusKey + ':issue');
  const toggle = displayFocus(el('button', 'Preview', 'issue-preview-toggle'), key + ':preview', focusKey + ':preview');
  toggle.type = 'button';
  toggle.setAttribute('aria-label', 'Preview issue #' + number);
  const preview = el('span', undefined, 'issue-preview');
  const state = issuePreviews.get(key) || { id: 'issue-preview-' + (++previewSequence), open: false, pinned: false, hovered: false, focused: false, dismissed: false };
  state.root = root;
  preview.id = state.id;
  preview.setAttribute('role', 'region');
  preview.setAttribute('aria-label', 'Cached issue #' + number);
  toggle.setAttribute('aria-controls', state.id);
  preview.append(
    el('strong', '#' + number + ' · ' + title),
    el('span', 'State: ' + (metadata?.state === 'open' || metadata?.state === 'closed' ? metadata.state : 'Unavailable'), 'muted'),
    el('span', 'Labels: ' + (metadata ? (metadata.labels?.length ? metadata.labels.map(scrub).join(', ') : 'None') : 'Unavailable'), 'muted'),
    el('span', metadata?.bodyExcerpt ? scrub(metadata.bodyExcerpt) : 'Excerpt unavailable.', 'issue-excerpt'),
  );
  if (!metadata) preview.append(el('span', 'Cached issue metadata unavailable.', 'muted'));
  state.paint = () => {
    preview.hidden = !state.open;
    toggle.setAttribute('aria-expanded', String(state.open));
  };
  issuePreviews.set(key, state);
  state.paint();
  const open = () => {
    if (!state.dismissed) state.open = true;
    state.paint();
  };
  const closeTransient = () => {
    if (!state.pinned && !state.hovered && !state.focused) state.open = false;
    state.paint();
  };
  root.addEventListener('mouseenter', () => {
    if (!state.hovered) state.dismissed = false;
    state.hovered = true;
    open();
  });
  root.addEventListener('mouseleave', () => { state.hovered = false; closeTransient(); });
  root.addEventListener('focusin', () => { state.focused = true; open(); });
  root.addEventListener('focusout', (event) => {
    // Removing a focused node during a repaint must not reset its disclosure state.
    if (displayPaintDepth) return;
    if (root.contains?.(event.relatedTarget)) return;
    state.focused = false;
    state.dismissed = false;
    closeTransient();
  });
  toggle.addEventListener('click', (event) => {
    event?.stopPropagation();
    state.pinned = !state.pinned;
    state.open = state.pinned;
    state.dismissed = !state.open;
    state.paint();
  });
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    dismissIssuePreviews();
  });
  root.append(name, toggle, preview);
  return root;
}

function visiblePeerState(display) {
  if (!display?.runId) return null;
  const buckets = lastSnapshot?.buckets;
  const runs = [...(buckets?.needsAttention || []), ...(buckets?.active || []), ...(buckets?.recentCompleted || []), ...(lastSnapshot?.history || [])];
  return runs.find((run) => run.runId === display.runId)?.state || null;
}

function peerIdentity(entry, key, fallback, focusKey = key) {
  const identity = el('span', undefined, 'peer-identity');
  identity.dataset.issuePreviewKey = key;
  const display = entry.peerDisplay;
  const issue = issueLabel(display, key, focusKey);
  if (issue) identity.append(issue);
  else identity.append(el('span', fallback + ' · Issue metadata unavailable', 'muted'));
  // Only peerDisplay.runId is authorized for navigation; peerRunId may be an opaque alias.
  if (typeof display?.runId === 'string' && display.runId) {
    const params = new URLSearchParams(location.search);
    params.set('run', display.runId);
    params.delete('task');
    const runLink = displayFocus(el('a', 'View run', 'peer-run-link'), key + ':run', focusKey + ':run');
    runLink.href = base + '?' + params.toString();
    identity.append(runLink);
  } else identity.append(el('span', 'Run link unavailable', 'muted'));
  return identity;
}

if (hasWindow) {
  try {
    bearerToken = window.sessionStorage.getItem('postbox_mc_token') || '';
  } catch {}
}

const historyPanel = byId('history');
const keyFor = (value) => String(value ?? '').replaceAll('_', ' ');
const tag = (value, kind) =>
  el('span', value, kind === true || kind === 'amber' ? 'tag amber' : kind ? 'tag ' + kind : 'tag');
// Legacy snapshots lack display metadata: stopped never implies cancellation, and
// updatedAt is the best available timestamp rather than a claimed stop event time.
function stoppedDisplay(board) {
  if (board?.state !== 'stopped') return null;
  const terminal = board.terminal;
  const kind = terminal?.kind === 'cancelled' ? 'cancelled' : 'stopped';
  const recordedAt = typeof terminal?.at === 'string' && Number.isFinite(Date.parse(terminal.at)) ? terminal.at : null;
  const fallbackAt = typeof board.updatedAt === 'string' && Number.isFinite(Date.parse(board.updatedAt)) ? board.updatedAt : null;
  return {
    kind,
    label: kind === 'cancelled' ? 'Cancelled' : 'Stopped',
    reason: typeof terminal?.reason === 'string' && terminal.reason.trim() ? scrub(terminal.reason).slice(0, 512) : null,
    at: recordedAt || fallbackAt,
    fallback: !recordedAt || terminal?.timestampSource !== 'cancellation_activity',
  };
}
const stoppedNextAction = 'Next action: Inspect retained results and start a new run for unfinished work.';
function appendStoppedBanner(target, stopped) {
  if (!stopped) return;
  const banner = el('div', undefined, 'insp-box terminal-banner');
  banner.setAttribute('data-terminal', stopped.kind);
  banner.append(
    el('strong', stopped.label + (stopped.at ? ' · ' + (stopped.fallback ? 'Last updated ' : '') + stopped.at : ' · Timestamp unavailable')),
    el('p', stopped.reason ? 'Reason: ' + stopped.reason : 'Reason not recorded.', 'muted'),
  );
  if (stopped.fallback && stopped.at) banner.append(el('p', 'The last run update is shown because no cancellation timestamp is recorded; it may be later than the stop.', 'muted'));
  banner.append(el('p', stoppedNextAction, 'muted'));
  target.append(banner);
}
const crossCrewPathRe = ${crossCrewPathPattern};
const crossCrewSensitiveRe = ${crossCrewSensitivePattern};
const crossCrewPrivatePathRe = ${crossCrewPrivatePathPattern};
const crossCrewKinds = { sequence: 'Sequence', deduplicate: 'Deduplicate', partition: 'Partition', shared_contract: 'Shared contract', escalate: 'Escalate' };
const crossCrewPactStates = { proposed: 'proposed', countered: 'countered', accepted: 'accepted', rejected: 'rejected', escalated: 'escalated', superseded: 'superseded' };
const crossCrewDependencyStates = { waiting: 'waiting', satisfied: 'satisfied', upstream_failed: 'upstream failed' };
const crossCrewDirections = { upstream: 'Upstream', downstream: 'Downstream' };
const crossCrewGitModes = { wait_only: 'Wait only', rebase_onto_peer: 'Rebase onto peer' };
function safeCrossCrewPath(path) {
  return typeof path === 'string' && path.length <= ${CROSS_CREW_SUMMARY_LIMITS.pathLength}
    && crossCrewPathRe.test(path) && !crossCrewSensitiveRe.test(path) && !crossCrewPrivatePathRe.test(path);
}
function addCrossCrew(target, summary, details = false, board = {}) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return;
  const entries = (items) => Array.isArray(items)
    ? items.slice(0, ${CROSS_CREW_SUMMARY_LIMITS.entries}).filter((item) => item && typeof item === 'object' && !Array.isArray(item)
      && typeof item.peerRunId === 'string' && item.peerRunId.length > 0 && item.peerRunId.length <= ${CROSS_CREW_SUMMARY_LIMITS.identifierLength})
    : [];
  const peers = new Map();
  const peer = (id) => {
    if (!peers.has(id)) peers.set(id, 'Peer ' + (peers.size + 1));
    return peers.get(id);
  };
  const rows = [];
  const context = (details ? 'board:' : 'rail:') + board.runId + ':peer:';
  const identity = (entry) => Number.isSafeInteger(entry.peerDisplay?.issueNumber) && entry.peerDisplay.issueNumber > 0
    ? '#' + entry.peerDisplay.issueNumber : peer(entry.peerRunId);
  for (const pact of entries(summary.pacts)) {
    if (!Object.hasOwn(crossCrewKinds, pact.kind) || !Object.hasOwn(crossCrewPactStates, pact.state) || ![1, 2].includes(pact.round)) continue;
    const state = crossCrewPactStates[pact.state];
    const warning = ['rejected', 'escalated'].includes(pact.state);
    peer(pact.peerRunId);
    rows.push({ entry: pact, key: 'pact:' + pact.pactId, warning,
      description: details ? identity(pact) + ' · ' + crossCrewKinds[pact.kind] + ' pact: ' + state + ' · Round ' + pact.round : 'Pact: ' + state });
  }
  // Grouped counts cover the full ledger. Legacy rows cannot supply distinct task counts.
  const grouped = Array.isArray(summary.dependencyGroups);
  const dependencies = grouped ? summary.dependencyGroups : summary.dependencies;
  const seen = new Set();
  const placements = new Map();
  for (const dependency of entries(dependencies)) {
    if (board.state === 'stopped' && dependency.direction === 'upstream' && dependency.state === 'waiting') continue;
    if (!Object.hasOwn(crossCrewDirections, dependency.direction) || !Object.hasOwn(crossCrewDependencyStates, dependency.state) || !Object.hasOwn(crossCrewGitModes, dependency.gitMode)) continue;
    const key = JSON.stringify([dependency.peerRunId, dependency.direction, dependency.gitMode, dependency.state]);
    if (seen.has(key)) continue;
    seen.add(key);
    let status = dependency.state;
    const warning = dependency.state === 'upstream_failed'
      || (dependency.direction === 'downstream' && dependency.state === 'waiting' && ['stopped', 'failed'].includes(board.state));
    if (warning) {
      const downstream = dependency.direction === 'downstream';
      const prerequisite = downstream ? board.state : visiblePeerState(dependency.peerDisplay);
      const reason = prerequisite === 'stopped' ? (downstream ? 'this run stopped' : 'prerequisite stopped')
        : prerequisite === 'failed' ? (downstream ? 'this run failed' : 'prerequisite failed')
        : downstream ? 'this prerequisite failed or stopped' : 'prerequisite failed or stopped';
      status = 'blocked (' + reason + ')';
    }
    const validCount = (value) => Number.isSafeInteger(value) && value >= 0;
    const counts = grouped && validCount(dependency.dependentTaskCount) && validCount(dependency.runWideDependencyCount)
      ? dependency.dependentTaskCount + (dependency.dependentTaskCount === 1 ? ' dependent task' : ' dependent tasks')
        + (dependency.runWideDependencyCount ? ' · ' + dependency.runWideDependencyCount + (dependency.runWideDependencyCount === 1 ? ' run-wide dependency' : ' run-wide dependencies') : '')
      : 'Dependent task count unavailable';
    const description = crossCrewDirections[dependency.direction] + ' ' + identity(dependency) + ' ' + status + ' · ' + crossCrewGitModes[dependency.gitMode] + ' · ' + counts;
    // Keep an issue's controls stable when its dependency state changes on a poll.
    const placement = JSON.stringify([dependency.peerDisplay?.runId || dependency.peerRunId, dependency.direction, dependency.gitMode]);
    const ordinal = placements.get(placement) || 0;
    placements.set(placement, ordinal + 1);
    rows.push({ entry: dependency, key: 'dependency:' + placement + ':' + ordinal, focusKey: 'dependency:' + placement, description, warning, dependency: true });
  }
  let conflicts = 0;
  for (const conflict of entries(summary.conflictWarnings)) {
    if (!Array.isArray(conflict.paths)) continue;
    const paths = [...new Set(conflict.paths.filter(safeCrossCrewPath))].slice(0, ${CROSS_CREW_SUMMARY_LIMITS.paths});
    rows.push({ entry: conflict, key: 'conflict:' + conflict.peerRunId + ':' + conflict.reportedAt,
      description: details ? 'Conflict warning · ' + identity(conflict) + ' · ' + (paths.length ? paths.join(', ') : 'paths withheld') : null, warning: true });
    conflicts += 1;
  }
  if (!rows.length) return;
  const section = el(details ? 'section' : 'div', undefined, details ? 'cross-crew-details' : 'cross-crew-badges');
  if (details) section.append(el('h3', 'Cross-crew'));
  else if (conflicts) section.append(tag(conflicts + (conflicts === 1 ? ' conflict warning' : ' conflict warnings'), 'amber'));
  for (const row of rows) {
    const node = el('div', undefined, (details ? 'cross-crew-row' : 'cross-crew-badge') + (row.dependency ? ' dependency-group' : '') + (row.warning ? ' amber' : ''));
    if (row.description) node.append(el('span', row.description));
    node.append(peerIdentity(row.entry, context + row.key, peer(row.entry.peerRunId), row.focusKey ? context + row.focusKey : undefined));
    section.append(node);
  }
  target.append(section);
}
const attentionNames = { needsAuthor: 'Needs Author', needsSupervisor: 'Needs Supervisor', deferred: 'Deferred', overdue: 'Overdue' };
function addAttention(target, item, compact = false) {
  const shown = new Set();
  for (const {kind, reason, deferredUntil} of item.attention || []) {
    if (compact && shown.has(kind)) continue;
    shown.add(kind);
    const why = reason === 'technical' ? 'Technical coordination' : reason === 'approval' ? 'Approval required' : 'Author decision';
    const when = deferredUntil ? ' until ' + deferredUntil.replace('T', ' ').slice(0, 16) + ' UTC' : '';
    const detail = why + when + (kind === 'overdue' ? ' · Reminders exhausted' : '');
    const badge = tag(attentionNames[kind], kind === 'deferred' ? '' : 'amber');
    badge.title = detail;
    target.append(badge);
    if (!compact) target.append(el('span', detail, 'muted'));
  }
}
const vwGenericCapability = 'required verification capability';
const vwMaxAgeSeconds = 31536000;
const vwMaxReplacements = 100;
const vwStageLabels = { work: 'Work', review: 'Review', qa: 'QA' };
const vwAttentionLabels = {
  waiting: 'Waiting (non-triage)',
  timed_escalation: 'Timed escalation',
  exhausted: 'Verification exhausted',
  suspect_ownership: 'Suspect ownership',
  assertion_failed: 'Assertion failed',
};
const vwEscalationLabels = {
  none: 'None',
  timed_wait: 'Timed wait escalation',
  replacement_exhausted: 'Replacement budget exhausted',
  manual_triage: 'Manual triage required',
};
const vwReasonLabels = {
  assertion_failed: 'Assertion failed',
  build_or_validation_failed: 'Build or validation failed',
  contract_or_output_mismatch: 'Contract or output mismatch',
  profile_unavailable: 'Verification profile unavailable',
  dependency_unavailable: 'Verification dependency unavailable',
  runtime_unavailable: 'Verification runtime unavailable',
  sandbox_denied: 'Verification sandbox denied',
  fixture_unavailable: 'Verification fixture unavailable',
  execution_interrupted: 'Verification execution interrupted',
  execution_timed_out: 'Verification execution timed out',
  input_unavailable: 'Verification input unavailable',
  unknown_outcome: 'Unknown verification outcome',
  unknown_reason: 'Unknown verification reason',
  untrusted_observation: 'Untrusted verification observation',
  missing_evidence: 'Missing verification evidence',
  contradictory_observation: 'Contradictory verification observation',
  mixed_observations: 'Mixed verification observations',
  awaiting_verification: 'Awaiting verification',
  suspect_lease: 'Suspect verification lease',
  replacement_exhausted: 'Verification replacement budget exhausted',
};
const vwNextActionLabels = {
  wait_for_capable_runner: 'Wait for a capable verification runner',
  inspect_timed_wait: 'Inspect timed verification wait',
  inspect_exhausted_verification: 'Inspect exhausted verification',
  inspect_suspect_ownership: 'Inspect suspect lease ownership',
  review_assertion_failure: 'Review verification assertion failure',
};
const vwAssertionReasons = new Set([
  'assertion_failed',
  'build_or_validation_failed',
  'contract_or_output_mismatch',
]);
const vwCapRe = /^[A-Za-z0-9._:-]{1,64}$/;
const vwSensitiveCapRe = /(?:bearer|password|secret|credential|tok_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|akia)/i;
const vwSkCapRe = /(?:^|[:._-])sk-/i;
const vwOpaqueCapRe = /[A-Za-z0-9_-]{24,}/;
function isSafeVwCapability(value) {
  if (value === vwGenericCapability) return true;
  if (typeof value !== 'string' || !vwCapRe.test(value)) return false;
  if (value.toLowerCase() === 'qa') return false;
  if (value.includes('..') || value.includes('://')) return false;
  if (vwSensitiveCapRe.test(value) || vwSkCapRe.test(value) || vwOpaqueCapRe.test(value)) return false;
  return true;
}
function isBoundedInt(value, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}
function safeVerificationWait(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Object.hasOwn(vwStageLabels, raw.stage)) return null;
  if (!Object.hasOwn(vwAttentionLabels, raw.attention)) return null;
  if (!Object.hasOwn(vwEscalationLabels, raw.escalation)) return null;
  if (!Object.hasOwn(vwReasonLabels, raw.reason)) return null;
  if (!Object.hasOwn(vwNextActionLabels, raw.nextAction)) return null;
  if (typeof raw.needsTriage !== 'boolean') return null;
  if (!isSafeVwCapability(raw.capability)) return null;
  const ageSeconds = raw.ageSeconds;
  const replacementsUsed = raw.replacementsUsed;
  const maxReplacements = raw.maxReplacements;
  if (ageSeconds !== undefined && !isBoundedInt(ageSeconds, vwMaxAgeSeconds)) return null;
  if (replacementsUsed !== undefined && !isBoundedInt(replacementsUsed, vwMaxReplacements)) return null;
  if (maxReplacements !== undefined && !isBoundedInt(maxReplacements, vwMaxReplacements)) return null;
  if (replacementsUsed !== undefined && maxReplacements !== undefined && replacementsUsed > maxReplacements) return null;
  const isAssertion = vwAssertionReasons.has(raw.reason);
  if (raw.attention === 'waiting') {
    if (raw.needsTriage !== false || raw.escalation !== 'none' || raw.nextAction !== 'wait_for_capable_runner' || isAssertion || raw.reason === 'suspect_lease' || raw.reason === 'replacement_exhausted') return null;
  } else if (raw.attention === 'timed_escalation') {
    if (raw.needsTriage !== true || raw.escalation !== 'timed_wait' || raw.nextAction !== 'inspect_timed_wait' || isAssertion || raw.reason === 'suspect_lease') return null;
  } else if (raw.attention === 'exhausted') {
    if (raw.needsTriage !== true || (raw.escalation !== 'replacement_exhausted' && raw.escalation !== 'manual_triage') || raw.nextAction !== 'inspect_exhausted_verification' || isAssertion || raw.reason === 'suspect_lease') return null;
    if (raw.escalation === 'replacement_exhausted' && replacementsUsed !== undefined && maxReplacements !== undefined && replacementsUsed !== maxReplacements) return null;
  } else if (raw.attention === 'suspect_ownership') {
    if (raw.needsTriage !== true || raw.escalation !== 'none' || raw.nextAction !== 'inspect_suspect_ownership' || isAssertion || raw.reason === 'replacement_exhausted') return null;
  } else if (raw.attention === 'assertion_failed') {
    if (raw.needsTriage !== true || raw.escalation !== 'none' || raw.nextAction !== 'review_assertion_failure' || !isAssertion) return null;
  }
  const clean = {
    stage: raw.stage,
    capability: raw.capability,
    reason: raw.reason,
    attention: raw.attention,
    needsTriage: raw.needsTriage,
    escalation: raw.escalation,
    nextAction: raw.nextAction,
  };
  if (ageSeconds !== undefined) clean.ageSeconds = ageSeconds;
  if (replacementsUsed !== undefined) clean.replacementsUsed = replacementsUsed;
  if (maxReplacements !== undefined) clean.maxReplacements = maxReplacements;
  return clean;
}
function formatVwAge(seconds) {
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return secs === 0 ? mins + 'm' : mins + 'm ' + secs + 's';
  }
  if (seconds < 86400) {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return mins === 0 ? hrs + 'h' : hrs + 'h ' + mins + 'm';
  }
  const days = Math.floor(seconds / 86400);
  const hrs = Math.floor((seconds % 86400) / 3600);
  return hrs === 0 ? days + 'd' : days + 'd ' + hrs + 'h';
}
function formatVwReplacements(vw) {
  if (vw.replacementsUsed !== undefined && vw.maxReplacements !== undefined) return 'Replacements: ' + vw.replacementsUsed + '/' + vw.maxReplacements;
  if (vw.replacementsUsed !== undefined) return 'Replacements used: ' + vw.replacementsUsed;
  if (vw.maxReplacements !== undefined) return 'Max replacements: ' + vw.maxReplacements;
  return null;
}
function formatVerificationWaitLine(vw) {
  const parts = [
    vwStageLabels[vw.stage],
    vwAttentionLabels[vw.attention],
    vwReasonLabels[vw.reason],
    vw.capability,
  ];
  if (vw.escalation !== 'none') parts.push(vwEscalationLabels[vw.escalation]);
  if (vw.ageSeconds !== undefined) parts.push(formatVwAge(vw.ageSeconds));
  const rep = formatVwReplacements(vw);
  if (rep) parts.push(rep);
  parts.push('Next: ' + vwNextActionLabels[vw.nextAction]);
  return parts.join(' · ');
}
function appendVerificationWaitBox(target, vw) {
  const box = el('div', undefined, 'insp-box');
  box.append(el('div', 'Verification Wait Diagnostic', 'insp-kicker'));
  const status = [vwStageLabels[vw.stage], vwAttentionLabels[vw.attention]];
  if (vw.escalation !== 'none') status.push(vwEscalationLabels[vw.escalation]);
  box.append(el('p', status.join(' · '), vw.needsTriage ? 'tag amber' : 'muted'));
  box.append(el('p', 'Capability: ' + vw.capability, 'muted'));
  box.append(el('p', 'Reason: ' + vwReasonLabels[vw.reason], 'muted'));
  if (vw.ageSeconds !== undefined) box.append(el('p', 'Wait age: ' + formatVwAge(vw.ageSeconds), 'muted'));
  const rep = formatVwReplacements(vw);
  if (rep) box.append(el('p', rep, 'muted'));
  box.append(el('p', 'Next action: ' + vwNextActionLabels[vw.nextAction], 'muted'));
  target.append(box);
}
const silence = (pulse) => 'Silent ' + Math.floor(pulse.silentSeconds / 60) + 'm';
const tokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const cost = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6, useGrouping: false });
const link = (label, url) => {
  const a = el('a', label, 'tag blue');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
};

function shortActor(actorId, role, login) {
  if (login) return '@' + scrub(login);
  const id = String(actorId || '');
  if (ulidRe.test(id)) return (role ? role + ' ' : '') + '#' + id.slice(-6);
  return scrub(id);
}

function cleanTaskTitle(rawTitle, taskId, runId) {
  let text = scrub(rawTitle || '').trim();
  if (!text) return taskId.startsWith(runId + ':') ? taskId.slice(runId.length + 1) : taskId;
  text = text.replace(/^Implement\\s+GitHub\\s+issue\\s+#(\\d+)\\s*(?:\\([^)]*\\))?\\s*:\\s*/i, '#$1 · ');
  if (text.length > 108) text = text.slice(0, 105).trimEnd() + '…';
  return text;
}

function cleanRunTitle(rawTitle, runId) {
  let text = scrub(rawTitle || '').trim();
  if (!text) return 'Run ' + String(runId).slice(-8);
  text = text.replace(/\s+in\s+worktree\s+\x60[^\x60]*\x60(?:\s+on\s+branch\s+\x60[^\x60]*\x60.*)?/i, '');
  text = text.replace(/\x60/g, '');
  return text.length > 88 ? text.slice(0, 85).trimEnd() + '…' : text;
}

function operatorHeaders(extra) {
  const headers = Object.assign({}, extra || {});
  if (bearerToken) headers.authorization = 'Bearer ' + bearerToken;
  else headers['x-postbox-actor'] = 'operator';
  return headers;
}

function addUsagePills(target, usage) {
  if (!usage) return;
  target.append(tag(tokens.format(usage.totalTokens) + ' tokens'));
  if (usage.estimatedCostUsd !== null) target.append(tag('≈$' + cost.format(usage.estimatedCostUsd)));
}

function addPulsePills(target, pulse) {
  const active = pulse.activeSubagents;
  if (active > 0) target.append(tag(active + (active === 1 ? ' subagent' : ' subagents'), 'blue'));
  if (!pulse.recentSteps?.length && pulse.stepCount > 0) {
    target.append(tag(pulse.stepCount + (pulse.stepCount === 1 ? ' step' : ' steps')));
  }
  addUsagePills(target, pulse.tokenUsage);
}

function stepDuration(ms) {
  if (ms === null || ms === undefined) return 'In progress';
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return Math.round(ms / 100) / 10 + 's';
  return Math.floor(ms / 60000) + 'm ' + Math.floor((ms / 1000) % 60) + 's';
}

function addStepTimeline(target, pulse, key, previous, current) {
  const steps = pulse.recentSteps;
  if (!steps?.length) return;
  const count = pulse.stepCount > steps.length ? steps.length + ' of ' + pulse.stepCount : steps.length;
  const details = el('details', undefined, 'step-timeline');
  details.open = previous.get(key)?.open ?? false;
  const list = el('ol');
  for (const step of steps) {
    const item = el('li');
    item.append(
      el('span', step.category, 'step-category'),
      el('span', scrub(step.label), 'step-label'),
      el('span', stepDuration(step.durationMs), 'step-dur'),
    );
    list.append(item);
  }
  details.append(el('summary', 'Live step timeline · ' + count + (count === 1 ? ' step' : ' steps')), list);
  current.set(key, details);
  target.append(details);
}

function syncUrl() {
  if (!hasWindow || !window.history?.replaceState || typeof URL === 'undefined') return;
  const url = new URL(location.href);
  if (selected) url.searchParams.set('run', selected);
  if (selectedTaskId) url.searchParams.set('task', selectedTaskId);
  else url.searchParams.delete('task');
  window.history.replaceState(window.history.state, '', url);
}

function boardChildCount(node) {
  return node.childNodes ? node.childNodes.length : (node.childElementCount || 0);
}

function boardSignature(board) {
  const peerStates = (board.crossCrew?.dependencyGroups || board.crossCrew?.dependencies || [])
    .map((entry) => visiblePeerState(entry.peerDisplay));
  return JSON.stringify([board, selectedTaskId, selectedWave, operatorMode, peerStates], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.keys(value)
          .sort()
          .reduce((acc, key) => {
            acc[key] = value[key];
            return acc;
          }, {})
      : value,
  );
}

function rememberWaveScrollPositions() {
  for (const [key, columns] of waveScrollers) {
    // Hidden views have no scroll bounds; keep their last visible positions.
    if (columns.clientWidth > 0) waveScrollPositions.set(key, columns.scrollLeft);
  }
}

function restoreWaveScrollPositions() {
  for (const [key, columns] of waveScrollers) {
    // Restore after insertion so the browser clamps to the current content width.
    if (columns.clientWidth > 0) columns.scrollLeft = waveScrollPositions.get(key) || 0;
  }
}

function selectRun(id) {
  if (id === selected) return;
  rememberWaveScrollPositions();
  waveScrollers.clear();
  lastPaintedBoardSignature = null;
  selected = id;
  selectedTaskId = null;
  selectedWave = 'all';
  lastRunDetail = null;
  syncUrl();
  if (activeView === 'pool') setView('kanban');
  byId('board').replaceChildren(el('p', 'Loading run…', 'status'));
  void refresh();
}

function selectTask(taskId) {
  selectedTaskId = taskId;
  syncUrl();
  if (lastBoard) {
    paintBoard(lastBoard);
    paintInspector(lastBoard, lastRunDetail);
  }
}

function setView(view) {
  if (hasWindow) window.postboxPortalShell?.navigate(view);
}

if (hasWindow) {
  window.postboxPortalShell?.onBeforeNavigate(rememberWaveScrollPositions);
  window.postboxPortalShell?.onNavigate((view) => {
    activeView = view;
    // History changes the view; keep its URL consistent with the retained live selection.
    syncUrl();
    if (view === 'kanban') restoreWaveScrollPositions();
  });
}

function showNotice(msg, isErr) {
  const box = byId('op-toast');
  if (!box) return;
  box.hidden = !msg;
  box.textContent = msg || '';
  box.className = isErr ? 'toast tag amber' : 'toast tag green';
}

async function operatorPost(path, body) {
  const res = await fetch('/v1' + path, {
    method: 'POST',
    headers: operatorHeaders(body !== undefined ? { 'content-type': 'application/json' } : undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try {
      const err = await res.json();
      if (err?.message) msg = err.message;
    } catch {}
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function paintRuns(id, runs, attention) {
  preserveDisplayFocus(() => renderRuns(id, runs, attention));
}

function renderRuns(id, runs, attention) {
  const target = byId(id);
  if (!target) return;
  target.replaceChildren();
  const needle = runFilterText.trim().toLowerCase();
  const filtered = needle
    ? runs.filter((r) =>
        String(r.title || '').toLowerCase().includes(needle) ||
        String(r.github?.issueMetadata?.title || '').toLowerCase().includes(needle) ||
        (r.github?.issueNumber && ('#' + r.github.issueNumber).includes(needle)) ||
        String(r.runId || '').toLowerCase().includes(needle),
      )
    : runs;
  if (!filtered.length) {
    target.append(el('p', 'No runs', 'muted'));
    return;
  }
  for (const run of filtered) {
    const card = el('article', undefined, 'run');
    card.dataset.runId = run.runId;
    if (run.runId === selected) card.setAttribute('aria-current', 'true');
    card.addEventListener('click', (event) => {
      if (event?.target?.closest?.('a, button, .issue-label')) return;
      selectRun(run.runId);
    });
    const button = displayFocus(el('button', undefined, 'run-select'), 'rail:' + run.runId + ':select');
    button.type = 'button';
    button.dataset.runId = run.runId;
    if (run.runId === selected) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => selectRun(run.runId));
    const top = el('span', undefined, 'run-top');
    const name = el('span', cleanRunTitle(run.title, run.runId), 'run-name');
    name.title = scrub(run.title || run.runId);
    const stopped = stoppedDisplay(run);
    const badgeKind = stopped ? '' : attention ? 'amber' : run.state === 'done' ? 'green' : run.state === 'executing' ? 'blue' : '';
    const badgeText = stopped ? stopped.label : attention
      ? run.ownerNeeded
        ? 'Needs Author'
        : 'Needs Triage'
      : keyFor(run.state);
    top.append(name);
    if (stopped || !run.attention?.length || run.waitReason === 'waiting_on_operator_triage') top.append(tag(!stopped && run.waitReason === 'waiting_on_operator_triage' ? 'Needs Triage' : badgeText, badgeKind));
    button.append(top);
    card.append(button);
    const issue = issueLabel(run.github, 'rail:' + run.runId + ':issue');
    if (issue) card.append(issue);
    addCrossCrew(card, run.crossCrew, false, run);
    if (!stopped && run.attention?.length) {
      const badges = el('span', undefined, 'pills');
      addAttention(badges, run, true);
      card.append(badges);
    }
    if (run.counts) {
      const sub = el('span', undefined, 'run-sub');
      if (run.totalWaves) sub.append(el('span', 'W' + run.currentWave + '/' + run.totalWaves));
      sub.append(el('span', run.counts.shippedTasks + '/' + run.counts.totalTasks + ' SHIP'));
      sub.append(el('span', '#' + String(run.runId).slice(-6)));
      card.append(sub);
    }
    target.append(card);
  }
}

function paintPool(nodes, runTitleMap) {
  const pool = byId('pool');
  if (!pool) return;
  const timelines = new Map();
  pool.replaceChildren();
  const busyNodes = nodes.filter((n) => n.busySlots > 0 || n.activeAssignments?.length > 0 || n.state === 'paused_limit');
  const poolTab = byId('tab-pool');
  if (poolTab) {
    poolTab.textContent = 'Live Contributor Pool (' + busyNodes.length + '/' + nodes.length + ')';
  }
  const shown = hasWindow && poolActiveOnly && busyNodes.length > 0 ? busyNodes : nodes;
  if (!shown.length) {
    pool.append(el('p', 'No active contributors', 'muted'));
    poolTimelines = timelines;
    return;
  }
  for (const node of shown) {
    const row = el('article', undefined, 'contributor');
    if (node.busySlots > 0) row.setAttribute('data-busy', 'true');
    const title = node.githubLogin ? '@' + scrub(node.githubLogin) : shortActor(node.userId, '', null);
    row.append(
      el('h3', title),
      el(
        'p',
        [
          scrub(node.hostLabel || 'Host'),
          node.providers.join(', ') || 'Provider unavailable',
          node.busySlots + '/' + node.maxSlots + ' busy',
        ].join(' · '),
        'muted',
      ),
    );
    if (node.state === 'paused_limit') row.append(tag('Hibernating', 'amber'));
    for (const [index, slot] of node.activeAssignments.entries()) {
      const pulse = slot.pulse;
      const runName = runTitleMap?.get(slot.runId);
      const shortTask = slot.taskId
        ? slot.taskId.startsWith(slot.runId + ':')
          ? slot.taskId.slice(slot.runId.length + 1)
          : slot.taskId.replace('task-', 'Task ')
        : slot.role;
      const activity = el(
        'p',
        [runName ? cleanRunTitle(runName, slot.runId) : null, shortTask, scrub(pulse.summary || keyFor(pulse.phase))]
          .filter(Boolean)
          .join(' · '),
      );
      if (pulse.isSilent) activity.append(' ', tag(silence(pulse), 'amber'));
      row.append(activity);
      const pills = el('div', undefined, 'pills');
      addPulsePills(pills, pulse);
      if (pills.childElementCount) row.append(pills);
      const key = JSON.stringify([node.nodeId, slot.runId, slot.taskId, slot.role, index]);
      addStepTimeline(row, pulse, key, poolTimelines, timelines);
    }
    pool.append(row);
  }
  poolTimelines = timelines;
}

function chooseDefaultTask(board) {
  if (!board?.tasks?.length) return null;
  if (selectedTaskId && board.tasks.some((t) => t.taskId === selectedTaskId)) return selectedTaskId;
  const priority =
    board.tasks.find((t) => t.ownerNeeded) ||
    board.tasks.find((t) => t.attention?.some((a) => a.kind !== 'deferred') || t.state === 'needs_human' || t.state === 'failed') ||
    board.tasks.find((t) => t.stage === 'in_dev' || t.stage === 'in_review') ||
    board.tasks[0];
  return priority?.taskId ?? null;
}

function paintBoard(board) {
  preserveDisplayFocus(() => renderBoard(board));
}

function renderBoard(board) {
  const target = byId('board');
  if (!target) return;
  const hasChildren = boardChildCount(target) > 0;
  if (!hasChildren) lastPaintedBoardSignature = null;
  lastBoard = board;
  selectedTaskId = chooseDefaultTask(board);
  const signature = boardSignature(board);
  if (hasChildren && signature === lastPaintedBoardSignature) {
    rememberWaveScrollPositions();
    return;
  }
  rememberWaveScrollPositions();
  waveScrollers.clear();
  const timelines = new Map();

  const stopped = stoppedDisplay(board);
  const head = el('div', undefined, 'board-head');
  const left = el('div');
  const heading = el('header', undefined, 'board-title');
  heading.append(
    el('h2', scrub(board.title)),
    tag(stopped?.label || keyFor(board.state), stopped ? '' : board.bucket === 'needs_attention' ? 'amber' : board.state === 'done' ? 'green' : 'blue'),
  );
  if (!stopped) addAttention(heading, board, board.tasks.length > 0);
  addUsagePills(heading, board.tokenUsage);
  const issue = issueLabel(board.github, 'board:' + board.runId + ':issue');
  if (issue) heading.append(issue);
  if (board.github?.prUrl) heading.append(link('PR #' + board.github.prNumber, board.github.prUrl));
  left.append(heading);

  const waveLabel = board.totalWaves ? 'Wave ' + board.currentWave + ' of ' + board.totalWaves : stopped ? 'No task plan' : 'Awaiting plan';
  const horizon = stopped ? '' : board.horizon.calibrating
    ? ' (calibrating)'
    : board.horizon.estimatedRemainingSeconds > 0
      ? ' · about ' + Math.ceil(board.horizon.estimatedRemainingSeconds / 60) + ' min remaining'
      : '';
  const progress = el('p', waveLabel + horizon, 'board-sub');
  if (board.counts) {
    progress.append(tag(board.counts.shippedTasks + '/' + board.counts.totalTasks + ' SHIP', board.counts.shippedTasks === board.counts.totalTasks && board.counts.totalTasks > 0 ? 'green' : ''));
  }
  if (!stopped && board.activeMembersCount) progress.append(tag(board.activeMembersCount + ' active'));
  if (board.historicalMembersCount) progress.append(' ', tag('+' + board.historicalMembersCount + ' finished'));
  left.append(progress);
  head.append(left);

  if (stopped) {
    const steerBar = byId('steer-bar');
    if (steerBar) steerBar.hidden = true;
  }
  if (operatorMode && !stopped) {
    const controls = el('div', undefined, 'board-controls');
    const terminal = ['done', 'stopped', 'failed'].includes(board.state);
    const pauseBtn = el('button', 'Pause', 'btn');
    pauseBtn.type = 'button';
    pauseBtn.disabled = terminal || board.state === 'paused';
    pauseBtn.addEventListener('click', async () => {
      try {
        await operatorPost('/crew/runs/' + encodeURIComponent(board.runId) + '/pause');
        showNotice('Crew paused', false);
        void refresh();
      } catch (e) {
        showNotice(e.message, true);
      }
    });
    const resumeBtn = el('button', 'Resume', board.state === 'paused' ? 'btn btn-accent' : 'btn');
    resumeBtn.type = 'button';
    resumeBtn.disabled = board.state !== 'paused';
    resumeBtn.addEventListener('click', async () => {
      try {
        await operatorPost('/crew/runs/' + encodeURIComponent(board.runId) + '/resume');
        showNotice('Crew resumed', false);
        void refresh();
      } catch (e) {
        showNotice(e.message, true);
      }
    });
    const steerToggle = el('button', 'Steer', 'btn');
    steerToggle.type = 'button';
    steerToggle.disabled = terminal;
    steerToggle.addEventListener('click', () => {
      const bar = byId('steer-bar');
      if (bar) bar.hidden = !bar.hidden;
    });
    controls.append(pauseBtn, resumeBtn, steerToggle);
    head.append(controls);
  }

  target.replaceChildren(head);
  appendStoppedBanner(target, stopped);
  addCrossCrew(target, board.crossCrew, true, board);

  const names = new Map(board.tasks.map((task) => [task.taskId, cleanTaskTitle(task.title, task.taskId, board.runId)]));
  const delivered = new Set(board.tasks.filter((task) => task.stage === 'delivered').map((task) => task.taskId));
  const medians = new Map(
    board.horizon.stageTelemetry
      .filter((stage) => stage.sampleCount >= 3)
      .map((stage) => [stage.stage, stage.medianSeconds]),
  );
  const waves = new Map();
  for (const task of board.tasks) {
    if (!waves.has(task.waveIndex)) waves.set(task.waveIndex, []);
    waves.get(task.waveIndex).push(task);
  }
  const boardVw =
    !stopped && board.stage !== 'delivered' ? safeVerificationWait(board.waitDiagnostic?.verificationWait) : null;
  if (boardVw) {
    target.append(el('p', formatVerificationWaitLine(boardVw), boardVw.needsTriage ? 'tag amber' : 'muted'));
  }
  if (!waves.size) {
    target.append(stopped
      ? el('p', stopped.label + ' before a task plan was available.', 'muted')
      : board.waitReason === 'waiting_on_operator_triage'
      ? el('p', 'Planning is blocked. Operator attention required.', 'tag amber')
      : el('p', 'Waiting for the task plan.', 'muted'));
    lastPaintedBoardSignature = signature;
    boardTimelines = timelines;
    return;
  }

  const sortedWaves = [...waves].sort((a, b) => a[0] - b[0]);
  if (sortedWaves.length > 1) {
    const waveBar = el('div', undefined, 'wave-tabs');
    const addWaveBtn = (val, label) => {
      const b = el('button', label, 'wave-tab');
      b.type = 'button';
      b.setAttribute('aria-selected', String(selectedWave === val));
      b.addEventListener('click', () => {
        selectedWave = val;
        paintBoard(board);
      });
      waveBar.append(b);
    };
    addWaveBtn('all', 'All Waves (' + board.tasks.length + ')');
    for (const [w, wTasks] of sortedWaves) {
      addWaveBtn(String(w), 'Wave ' + w + ' (' + wTasks.length + ')');
    }
    target.append(waveBar);
  }

  for (const [wave, tasks] of sortedWaves) {
    if (selectedWave !== 'all' && String(wave) !== selectedWave) continue;
    const waveSection = el('section', undefined, 'wave');
    const waveHead = el('div', undefined, 'wave-head');
    const waveShipped = tasks.filter((t) => t.stage === 'delivered').length;
    waveHead.append(
      el('h3', 'Wave ' + wave + ' of ' + board.totalWaves),
      el('span', waveShipped + '/' + tasks.length + ' delivered'),
    );
    const columns = el('div', undefined, 'stages');
    waveScrollers.set(JSON.stringify([board.runId, wave]), columns);
    waveSection.append(waveHead, columns);

    const waveComplete = tasks.length > 0 && waveShipped === tasks.length && board.totalWaves > 1 && selectedWave === 'all';
    const displayStages = stopped ? [[stopped.kind, stopped.label], ['delivered', 'Delivered']] : stages;
    const displayStage = (task) => stopped && task.stage !== 'delivered' ? stopped.kind : task.stage;
    const visibleStages = displayStages.filter(([key]) =>
      waveComplete
        ? tasks.some((item) => displayStage(item) === key)
        : (!stopped && coreStageKeys.has(key)) || tasks.some((item) => displayStage(item) === key),
    );
    for (const [key, label] of visibleStages) {
      const stageTasks = tasks.filter((item) => displayStage(item) === key);
      const stage = el('section', undefined, 'stage');
      const stageHead = el('div', undefined, 'stage-head');
      const median = stopped ? null : medians.get(key);
      const medTxt = median != null ? ' · ' + (median < 60 ? median + 's' : Math.ceil(median / 60) + 'm') : '';
      stageHead.append(el('h4', label + medTxt), el('span', String(stageTasks.length)));
      stage.append(stageHead);
      const cardsWrap = waveComplete && stageTasks.length > 1 ? el('div', undefined, 'stage-done-grid') : stage;
      if (cardsWrap !== stage) stage.append(cardsWrap);

      for (const task of stageTasks) {
        const card = el('article', undefined, 'card');
        if (task.taskId === selectedTaskId) card.setAttribute('aria-selected', 'true');
        if (!stopped && (task.ownerNeeded || task.attention?.some((a) => a.kind !== 'deferred') || task.state === 'needs_human' || task.state === 'failed')) {
          card.setAttribute('data-attention', 'true');
        }
        card.addEventListener('click', () => selectTask(task.taskId));
        const cardTitle = el('h4', cleanTaskTitle(task.title, task.taskId, board.runId));
        cardTitle.title = scrub(task.title || task.taskId);
        card.append(cardTitle);

        const meta = el('p', undefined, 'card-meta');
        meta.append(el('span', 'Attempt ' + (task.attempt + 1) + '/' + task.maxAttempts));
        if (task.assignee) {
          meta.append(
            el('span', '·'),
            el('span', shortActor(task.assignee.actorId, task.role, task.assignee.githubLogin)),
          );
          if (task.assignee.provider) meta.append(el('span', '· ' + scrub(task.assignee.provider)));
          if (task.assignee.host) meta.append(el('span', '· ' + scrub(task.assignee.host)));
        }
        card.append(meta);

        const dependencies =
          task.waitDiagnostic?.dependencyIds || task.dependsOn.filter((id) => !delivered.has(id));
        if (!stopped && dependencies?.length) {
          card.append(
            el(
              'p',
              'Waiting for ' + dependencies.map((id) => names.get(id) || id).filter(Boolean).join(', '),
              'muted',
            ),
          );
        } else if (!stopped && !task.attention?.length && task.waitDiagnostic && task.stage !== 'delivered') {
          card.append(el('p', scrub(task.waitDiagnostic.detail), 'muted'));
        }
        const taskVw = !stopped && task.stage !== 'delivered' ? safeVerificationWait(task.waitDiagnostic?.verificationWait) : null;
        if (taskVw) card.append(el('p', formatVerificationWaitLine(taskVw), taskVw.needsTriage ? 'tag amber' : 'muted'));

        const pills = el('div', undefined, 'pills');
        if (stopped && task.stage !== 'delivered') pills.append(tag(stopped.label));
        if (!stopped) addAttention(pills, task);
        if (task.stage === 'delivered' && !task.findingsSummary.p1 && !task.findingsSummary.p2) {
          pills.append(tag('SHIP', 'green'));
        }
        for (const severity of ['p1', 'p2', 'p3']) {
          const count = task.findingsSummary[severity];
          if (count) pills.append(tag(severity.toUpperCase() + ' ' + count, severity === 'p1' ? 'amber' : ''));
        }
        if (task.decisionsCount) {
          pills.append(tag(task.decisionsCount + (task.decisionsCount === 1 ? ' decision' : ' decisions')));
        }
        const pulse = stopped ? null : task.assignee?.pulse;
        if (pulse?.isSilent) pills.append(tag(silence(pulse), 'amber'));
        if (pulse) addPulsePills(pills, pulse);
        if (pills.childElementCount) card.append(pills);
        if (pulse && !hasWindow) {
          const tKey = JSON.stringify([board.runId, task.taskId, task.attempt, task.assignee.actorId]);
          addStepTimeline(card, pulse, tKey, boardTimelines, timelines);
        }
        cardsWrap.append(card);
      }
      columns.append(stage);
    }
    target.append(waveSection);
  }
  restoreWaveScrollPositions();
  lastPaintedBoardSignature = signature;
  boardTimelines = timelines;
}

function paintInspector(board, detail) {
  const insp = byId('inspector');
  if (!insp) return;
  insp.replaceChildren();
  const stopped = stoppedDisplay(board);
  if (!board || !board.tasks?.length) {
    insp.append(
      el('div', 'X-Ray · Native Step Telemetry', 'insp-kicker'),
      el('p', stopped ? stopped.label + ' before a task plan was available.' : 'Select a crew run and task card to inspect live hook steps, decisions, and approvals.', 'muted'),
    );
    if (stopped) appendStoppedBanner(insp, stopped);
    return;
  }
  const task = board.tasks.find((t) => t.taskId === selectedTaskId) || board.tasks[0];
  if (!task) return;

  const rawTask = detail?.tasks?.find((t) => t.id === task.taskId);
  const pendingReqs = (detail?.requests || []).filter(
    (r) =>
      r.result?.status === 'needs_decision' &&
      (!r.payload?.affectedTaskIds?.length || r.payload.affectedTaskIds.includes(task.taskId)),
  );
  const pendingRecovery = (detail?.reviewRecoveries || []).find(
    (r) => r.taskId === task.taskId && (r.status === 'pending' || r.status === 'needs_operator'),
  );

  insp.append(
    el('div', 'X-Ray · Native Step Telemetry', 'insp-kicker'),
    el('h3', cleanTaskTitle(task.title, task.taskId, board.runId), 'insp-title'),
  );

  const pills = el('div', undefined, 'pills');
  const stageName = stopped && task.stage !== 'delivered' ? stopped.label : stages.find(([k]) => k === task.stage)?.[1] || task.stage;
  pills.append(
    tag(stageName, task.stage === 'delivered' ? 'green' : 'blue'),
    tag('Wave ' + task.waveIndex),
    tag('Attempt ' + (task.attempt + 1) + '/' + task.maxAttempts),
  );
  if (task.assignee) {
    pills.append(tag(shortActor(task.assignee.actorId, task.role, task.assignee.githubLogin)));
    if (task.assignee.provider) pills.append(tag(scrub(task.assignee.provider)));
    if (task.assignee.host) pills.append(tag(scrub(task.assignee.host)));
  }
  if (!stopped) addAttention(pills, task);
  if (task.assignee?.pulse?.tokenUsage) addUsagePills(pills, task.assignee.pulse.tokenUsage);
  if (task.reviewedSha) pills.append(tag('SHA ' + String(task.reviewedSha).slice(0, 7)));
  insp.append(pills);
  if (task.failureReason) insp.append(el('p', 'Failure: ' + scrub(task.failureReason), 'tag amber'));

  if (stopped && task.stage !== 'delivered') insp.append(el('p', stoppedNextAction, 'muted'));
  if (!stopped && task.attention?.some((item) => item.reason !== 'approval')) {
    const hint = task.attention.some((item) => item.reason === 'owner_decision')
      ? 'The supervisor can relay the decision from its private Postbox inbox.'
      : 'The crew supervisor handles this technical hold. No author decision is required for it.';
    insp.append(el('p', hint, 'muted'));
  }
  if (operatorMode && !stopped && (pendingReqs.length > 0 || task.state === 'needs_human' || task.state === 'failed' || (task.ownerNeeded && !task.attention?.length))) {
    const actionBox = el('div', undefined, 'insp-box');
    actionBox.setAttribute('data-alert', 'true');
    actionBox.append(
      el('strong', task.ownerNeeded ? '● Needs Author · Operator Input' : '● Needs Triage · Operator Recovery'),
    );
    if (pendingReqs[0]) {
      const req = pendingReqs[0];
      actionBox.append(el('p', scrub(req.payload?.reason || req.payload?.scopeRationale || 'Change request awaiting decision.')));
      const guideInput = el('input', undefined, 'input');
      guideInput.placeholder = 'Guidance for worker…';
      const btnRow = el('div', undefined, 'pills');
      const approveBtn = el('button', 'Approve', 'btn btn-accent');
      approveBtn.type = 'button';
      approveBtn.addEventListener('click', async () => {
        try {
          await operatorPost(
            '/crew/runs/' + encodeURIComponent(board.runId) + '/change-requests/' + encodeURIComponent(req.key) + '/decision',
            {
              key: 'mc-approve-' + req.key + '-' + Date.now(),
              expectedRevision: detail.revision,
              decision: 'approve',
              guidance: guideInput.value || 'Approved from Mission Control.',
              affectedTaskIds: req.payload?.affectedTaskIds || [task.taskId],
            },
          );
          showNotice('Change request approved', false);
          void refresh();
        } catch (e) {
          showNotice(e.message, true);
        }
      });
      const declineBtn = el('button', 'Decline & Retry', 'btn');
      declineBtn.type = 'button';
      declineBtn.addEventListener('click', async () => {
        try {
          const g = guideInput.value || 'Keep current scope and complete verification.';
          await operatorPost(
            '/crew/runs/' + encodeURIComponent(board.runId) + '/change-requests/' + encodeURIComponent(req.key) + '/decision',
            {
              key: 'mc-decline-' + req.key + '-' + Date.now(),
              expectedRevision: detail.revision,
              decision: 'decline',
              guidance: g,
              affectedTaskIds: req.payload?.affectedTaskIds || [task.taskId],
            },
          );
          await operatorPost(
            '/crew/runs/' + encodeURIComponent(board.runId) + '/tasks/' + encodeURIComponent(task.taskId) + '/retry',
            {
              key: 'mc-retry-' + req.key + '-' + Date.now(),
              expectedRevision: detail.revision + 1,
              guidance: g,
              autoResume: true,
            },
          );
          showNotice('Declined & re-dispatched task', false);
          void refresh();
        } catch (e) {
          showNotice(e.message, true);
        }
      });
      btnRow.append(approveBtn, declineBtn);
      actionBox.append(guideInput, btnRow);
    } else if (detail && (task.state === 'needs_human' || task.state === 'failed')) {
      if (pendingRecovery?.feedback) actionBox.append(el('p', scrub(pendingRecovery.feedback)));
      const retryInput = el('input', undefined, 'input');
      retryInput.placeholder = 'Retry guidance for next attempt…';
      const retryBtn = el('button', 'Retry Task & Resume', 'btn btn-accent');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', async () => {
        try {
          await operatorPost(
            '/crew/runs/' + encodeURIComponent(board.runId) + '/tasks/' + encodeURIComponent(task.taskId) + '/retry',
            {
              key: 'mc-retry-' + task.taskId + '-' + Date.now(),
              expectedRevision: detail.revision,
              guidance: retryInput.value || 'Retry authorized from Mission Control.',
              autoResume: true,
            },
          );
          showNotice('Task queued for retry', false);
          void refresh();
        } catch (e) {
          showNotice(e.message, true);
        }
      });
      actionBox.append(retryInput, retryBtn);
    }
    insp.append(actionBox);
  }

  const pulse = task.assignee?.pulse;
  const stepBox = el('div', undefined, 'insp-box');
  stepBox.append(el('div', 'Sanitized Hook Events', 'insp-kicker'));
  if (pulse) {
    const summaryText = stopped ? 'Recorded task activity.' : [keyFor(pulse.phase), scrub(pulse.summary)].filter(Boolean).join(' · ');
    const line = el('p', summaryText);
    if (!stopped && pulse.isSilent) line.append(' ', tag(silence(pulse), 'amber'));
    stepBox.append(line);
    if (pulse.recentSteps?.length) {
      const ul = el('ul', undefined, 'step-list');
      for (const s of [...pulse.recentSteps].reverse()) {
        const li = el('li');
        li.append(
          el('span', s.category, 'step-category'),
          el('span', scrub(s.label), 'step-label'),
          el('span', stopped && s.durationMs == null ? 'Duration not recorded' : stepDuration(s.durationMs), 'step-dur'),
        );
        ul.append(li);
      }
      stepBox.append(ul);
    } else {
      stepBox.append(el('p', stopped ? 'No hook step events recorded for this attempt.' : 'No hook step events recorded for this attempt yet.', 'muted'));
    }
  } else {
    stepBox.append(
      el(
        'p',
        task.stage === 'delivered'
          ? 'Task shipped and verified by independent reviewer.'
          : stopped
            ? stopped.label + '. Retained task history.'
            : task.waitDiagnostic?.detail
            ? scrub(task.waitDiagnostic.detail)
            : 'Waiting for an active worker assignment.',
        'muted',
      ),
    );
  }
  insp.append(stepBox);

  const inspVw = !stopped && task.stage !== 'delivered' ? safeVerificationWait(task.waitDiagnostic?.verificationWait) : null;
  if (inspVw) appendVerificationWaitBox(insp, inspVw);

  const fullDesc = scrub(rawTask?.description || task.description || task.title || '');
  if (fullDesc) {
    const briefBox = el('div', undefined, 'insp-box');
    briefBox.append(el('div', 'Task Brief', 'insp-kicker'), el('div', fullDesc, 'insp-desc'));
    insp.append(briefBox);
  }

  const decisions = rawTask?.taskDecisions || [];
  if (decisions.length > 0) {
    const decBox = el('div', undefined, 'insp-box');
    decBox.append(el('div', 'Recorded Decisions (' + decisions.length + ')', 'insp-kicker'));
    for (const d of decisions) {
      decBox.append(
        el('p', '[Class ' + d.decisionClass + '] ' + scrub(d.choice) + ' — ' + scrub(d.rationale), 'muted'),
      );
    }
    insp.append(decBox);
  }
}

function paintDecisionsView(board, detail) {
  const target = byId('decisions-content');
  if (!target) return;
  target.replaceChildren();
  if (!board) {
    target.append(el('p', 'Select a crew run to inspect its decision ledger and member roster.', 'muted'));
    return;
  }
  if (!detail) {
    target.append(
      el(
        'p',
        operatorMode
          ? 'Loading run decision ledger…'
          : 'Sign in with an Operator token (Auth button above) to inspect full Class B/C decision rationale and member threads.',
        'muted',
      ),
    );
    return;
  }

  const members = detail.members || [];
  const memSec = el('div', undefined, 'insp-box');
  memSec.append(el('div', 'Crew Member Roster (' + members.length + ')', 'insp-kicker'));
  const memGrid = el('div', undefined, 'pool');
  for (const m of members) {
    const card = el('div', undefined, 'contributor');
    if (m.state === 'active' || m.state === 'spawning') card.setAttribute('data-busy', 'true');
    card.append(
      el('h3', m.role + ' · #' + String(m.id).slice(-6)),
      el('p', 'State: ' + m.state + (m.bbThreadId ? ' · Thread: ' + scrub(m.bbThreadId) : ''), 'muted'),
    );
    if (m.currentActivity) card.append(el('p', scrub(m.currentActivity)));
    memGrid.append(card);
  }
  memSec.append(memGrid);
  target.append(memSec);

  const digest = detail.decisionsDigest || [];
  const decSec = el('div', undefined, 'insp-box');
  decSec.append(el('div', 'Engineering Decision Ledger (' + digest.length + ')', 'insp-kicker'));
  if (!digest.length) {
    decSec.append(el('p', 'No Class B or Class C decisions recorded on this run yet.', 'muted'));
  } else {
    for (const d of digest) {
      const row = el('div', undefined, 'card');
      row.append(
        el('h4', '[Class ' + d.decisionClass + '] ' + scrub(d.choice)),
        el('p', scrub(d.rationale), 'muted'),
      );
      decSec.append(row);
    }
  }
  target.append(decSec);
}

async function loadPublic(path, query) {
  const qs = query.toString();
  const result = await fetch(base + path + (qs ? '?' + qs : ''), { cache: 'no-store' });
  if (!result.ok) throw new Error(String(result.status));
  return result.json();
}

async function loadOperator(path, query) {
  const qs = query ? query.toString() : '';
  const result = await fetch('/v1' + path + (qs ? '?' + qs : ''), {
    cache: 'no-store',
    headers: operatorHeaders(),
  });
  if (result.status === 401 || result.status === 403) return null;
  if (!result.ok) throw new Error(String(result.status));
  return result.json();
}

async function refresh() {
  if (busy) {
    queued = true;
    return;
  }
  busy = true;
  const prog = byId('mc-progress');
  if (prog) prog.setAttribute('data-busy', 'true');
  clearTimeout(timer);

  const query = new URLSearchParams();
  if (params.has('projectPath')) query.set('projectPath', params.get('projectPath'));
  const dataQuery = new URLSearchParams(query);
  if (historyPanel?.open) dataQuery.set('history', 'true');

  if (hasWindow) void window.postboxFactoryPortal?.loadMe({ background: true });

  try {
    let snapshot = null;
    let historyItems = [];
    const portalView = document.documentElement?.dataset?.portal === 'true' && !bearerToken;
    if (portalView) operatorMode = false;
    if (hasWindow && !portalView) {
      const opNow = await loadOperator('/crew/now', query);
      if (opNow) {
        operatorMode = true;
        operatorChecked = true;
        snapshot = opNow;
        if (historyPanel?.open) {
          const pubHist = await loadPublic('/data', dataQuery);
          historyItems = pubHist.history || [];
        }
      } else {
        operatorMode = false;
        operatorChecked = true;
      }
    }
    if (!snapshot) {
      const pub = await loadPublic('/data', dataQuery);
      snapshot = pub;
      historyItems = pub.history || [];
    }

    lastSnapshot = snapshot;
    if (hasWindow) window.postboxFactoryPortal?.updateSnapshot(snapshot);
    const portalLink = byId('factory-link');
    if (portalLink) {
      portalLink.hidden = !snapshot.portalAccess;
      portalLink.textContent = snapshot.portalAccess === 'signed-out' ? 'Sign in via Factory' : 'Factory Portal';
    }
    const modeEl = byId('mode-badge');
    if (modeEl) {
      modeEl.textContent = operatorMode ? '● Live Operator'
        : snapshot.portalAccess === 'observer' ? 'Factory · read only'
        : snapshot.portalAccess === 'restricted' ? 'Operator access required'
        : 'Observer';
      modeEl.setAttribute('data-mode', operatorMode ? 'operator' : 'observer');
    }

    const groups = snapshot.buckets;
    const visible = [...groups.needsAttention, ...groups.active, ...groups.recentCompleted];
    const runTitleMap = new Map(visible.map((r) => [r.runId, r.title]));
    if (!selected && !defaultSelected && visible.length) {
      selected = visible[0].runId;
      defaultSelected = true;
    }

    for (const [id, chipId, field] of [
      ['author-count', 'chip-author', 'needsAuthor'],
      ['supervisor-count', 'chip-supervisor', 'needsSupervisor'],
      ['deferred-count', 'chip-deferred', 'deferred'],
      ['overdue-count', 'chip-overdue', 'overdue'],
      ['triage-count', 'chip-triage', 'needsTriage'],
      ['silent-count', 'chip-silent', 'silentSlots'],
      ['quota-count', 'chip-quota', 'hibernatingSlots'],
    ]) {
      const val = snapshot.attentionCounts[field] ?? 0;
      const dd = byId(id);
      if (dd) dd.textContent = val;
      const chip = byId(chipId);
      if (chip) chip.setAttribute('data-alert', String(field !== 'deferred' && val > 0));
    }

    paintPool(snapshot.contributorPool, runTitleMap);
    preserveDisplayFocus(() => {
      paintRuns('attention', groups.needsAttention, true);
      paintRuns('running', groups.active, false);
      paintRuns('finished', groups.recentCompleted, false);
      if (historyPanel?.open && dataQuery.has('history')) paintRuns('archive', historyItems, false);
      else byId('archive')?.replaceChildren();
    });
    if (byId('history-count')) byId('history-count').textContent = 'History (' + groups.historyCount + ')';
    if (byId('status')) byId('status').textContent = 'Updated ' + new Date(snapshot.generatedAt).toLocaleTimeString();

    const opened = selected;
    if (opened) {
      const listed = visible.find((item) => item.runId === opened);
      const board =
        listed ||
        (operatorMode
          ? await loadOperator('/crew/runs/' + encodeURIComponent(opened) + '/board', query)
          : await loadPublic('/runs/' + encodeURIComponent(opened) + '/board', query));
      let detail = null;
      if (hasWindow && operatorMode) {
        try {
          detail = await loadOperator('/crew/runs/' + encodeURIComponent(opened));
        } catch {}
      }
      if (opened === selected && board) {
        lastRunDetail = detail;
        paintBoard(board);
        paintInspector(board, detail);
        paintDecisionsView(board, detail);
      }
    } else {
      lastBoard = null;
      lastPaintedBoardSignature = null;
      waveScrollers.clear();
      const message = snapshot.portalAccess === 'signed-out' && !visible.length
        ? 'Sign in via the Factory Portal to view private runs.' : 'Select a run to inspect its pipeline.';
      byId('board')?.replaceChildren(el('p', message, 'status'));
      paintInspector(null, null);
      paintDecisionsView(null, null);
    }
  } catch (error) {
    if (error.message === '404') {
      lastBoard = null;
      lastRunDetail = null;
      lastPaintedBoardSignature = null;
      waveScrollers.clear();
      paintInspector(null, null);
      paintDecisionsView(null, null);
      const message = lastSnapshot?.portalAccess === 'signed-out'
        ? 'Sign in via the Factory Portal to view private runs.' : 'Run unavailable for this view.';
      byId('board')?.replaceChildren(el('p', message, 'status'));
    } else if (byId('status')) {
      byId('status').textContent = 'Could not refresh Mission Control. Retrying…';
    }
  } finally {
    pruneDisplayState();
    busy = false;
    if (prog) prog.setAttribute('data-busy', 'false');
    const delay = queued ? 0 : 3000;
    queued = false;
    timer = setTimeout(refresh, delay);
  }
}

if (historyPanel) {
  historyPanel.addEventListener('toggle', () => {
    if (historyPanel.open) void refresh();
  });
}

if (hasWindow) {
  byId('btn-refresh')?.addEventListener('click', () => void refresh());
  byId('btn-auth')?.addEventListener('click', () => {
    const bar = byId('auth-bar');
    if (bar) bar.hidden = !bar.hidden;
  });
  byId('btn-auth-save')?.addEventListener('click', () => {
    const inp = byId('auth-input');
    bearerToken = inp?.value?.trim() || '';
    try {
      if (bearerToken) window.sessionStorage.setItem('postbox_mc_token', bearerToken);
      else window.sessionStorage.removeItem('postbox_mc_token');
    } catch {}
    const bar = byId('auth-bar');
    if (bar) bar.hidden = true;
    void refresh();
  });
  byId('btn-pool-filter')?.addEventListener('click', () => {
    poolActiveOnly = !poolActiveOnly;
    const btn = byId('btn-pool-filter');
    if (btn) btn.textContent = poolActiveOnly ? 'Showing: Active Slots (Show All)' : 'Showing: All Nodes (Active Only)';
    if (lastSnapshot) {
      const g = lastSnapshot.buckets;
      const map = new Map([...g.needsAttention, ...g.active, ...g.recentCompleted].map((r) => [r.runId, r.title]));
      paintPool(lastSnapshot.contributorPool, map);
    }
  });
  byId('run-filter')?.addEventListener('input', (ev) => {
    runFilterText = ev.target?.value || '';
    if (lastSnapshot) {
      paintRuns('attention', lastSnapshot.buckets.needsAttention, true);
      paintRuns('running', lastSnapshot.buckets.active, false);
      paintRuns('finished', lastSnapshot.buckets.recentCompleted, false);
    }
  });
  byId('btn-steer-send')?.addEventListener('click', async () => {
    const inp = byId('steer-input');
    const msg = inp?.value?.trim();
    if (!msg || !selected) return;
    try {
      await operatorPost('/crew/runs/' + encodeURIComponent(selected) + '/guidance', { guidance: msg });
      inp.value = '';
      const bar = byId('steer-bar');
      if (bar) bar.hidden = true;
      showNotice('Guidance delivered to crew', false);
      void refresh();
    } catch (e) {
      showNotice(e.message, true);
    }
  });
}

void refresh();
`;

/** Both public entry points compose this document; the URL selects the initial view. */
export function buildMissionControlDocument(options: MissionControlPresentationOptions = {}) {
  return buildPortalDocument({
    title: 'Postbox Mission Control',
    heading: 'Mission Control',
    ...options,
    brandHtml: `      <span id="mode-badge" class="mode-badge">Observer</span>
      <p id="status" class="status" role="status">Connecting…</p>
`,
    actionsHtml: `      <span id="op-toast" class="toast" hidden></span>
      <a id="factory-link" class="btn btn-accent" href="/factory" hidden>Factory Portal</a>
      <button id="btn-refresh" type="button" class="btn">Refresh</button>
      <button id="btn-auth" type="button" class="btn">Auth</button>
${options.portalEnabled ? FACTORY_PORTAL_IDENTITY_HTML : ''}`,
    commonHtml: `  <div id="mc-progress" class="mc-progress"><div class="mc-progress-bar"></div></div>
  <div id="auth-bar" class="auth-bar" hidden>
    <input id="auth-input" type="password" class="input" placeholder="Bearer token for multi-tenant engine (leave empty in local mode)">
    <button id="btn-auth-save" type="button" class="btn btn-accent">Apply Token</button>
  </div>
  <div id="steer-bar" class="steer-bar" hidden>
    <input id="steer-input" type="text" class="input" placeholder="Send live steering guidance to the selected crew…">
    <button id="btn-steer-send" type="button" class="btn btn-accent">Send Guidance</button>
  </div>
  <section class="pulse-strip" aria-labelledby="now-heading">
    <h2 id="now-heading" class="pulse-label">Now Pulse</h2>
    <dl class="metrics">
      <div id="chip-author" class="metric-chip"><dt>Needs Author</dt><dd id="author-count">—</dd></div>
      <div id="chip-supervisor" class="metric-chip"><dt>Needs Supervisor</dt><dd id="supervisor-count">—</dd></div>
      <div id="chip-deferred" class="metric-chip"><dt>Deferred</dt><dd id="deferred-count">—</dd></div>
      <div id="chip-overdue" class="metric-chip"><dt>Overdue</dt><dd id="overdue-count">—</dd></div>
      <div id="chip-triage" class="metric-chip"><dt>Needs Triage</dt><dd id="triage-count">—</dd></div>
      <div id="chip-silent" class="metric-chip"><dt>Silent Slots</dt><dd id="silent-count">—</dd></div>
      <div id="chip-quota" class="metric-chip"><dt>Hibernating Slots</dt><dd id="quota-count">—</dd></div>
    </dl>
  </section>
`,
    views: [
      {
        id: 'kanban',
        className: 'mc-body',
        html: `    <nav class="mc-rail" aria-label="Crew runs">
      <input id="run-filter" type="search" class="input rail-filter" placeholder="Filter crews…">
      <section><h2>Needs Attention</h2><div id="attention"></div></section>
      <section><h2>Running</h2><div id="running"></div></section>
      <section><h2>Recently Finished (24h)</h2><div id="finished"></div></section>
      <details id="history"><summary id="history-count">History</summary><div id="archive"></div></details>
    </nav>
    <main id="board" class="mc-center" aria-label="Stage and wave pipeline"><p class="status">Loading runs…</p></main>
    <aside id="inspector" class="mc-inspector" aria-label="Task X-Ray inspector"></aside>
`,
        css,
        script,
      },
      {
        id: 'pool',
        className: 'alt-view',
        html: `    <div class="alt-head">
      <h2 id="pool-heading">Live Contributor Pool</h2>
      <button id="btn-pool-filter" type="button" class="btn">Showing: Active Slots (Show All)</button>
    </div>
    <div id="pool" class="pool"></div>
`,
      },
      {
        id: 'decisions',
        className: 'alt-view',
        html: `    <div id="decisions-content"></div>
`,
      },
      ...(options.portalEnabled ? factoryPortalViewFragments() : []),
    ],
  });
}
