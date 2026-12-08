import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  MissionControlBoardParams,
  MissionControlQuerySchema,
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  type CrewBoardResponse,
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

const WEB_PATH = '/mission-control';
const DAY_MS = 24 * 60 * 60 * 1000;
const runIdPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const projectQuery = Type.Object({ projectPath: MissionControlQuerySchema.properties.projectPath });
const dataQuery = Type.Object({
  ...projectQuery.properties,
  history: Type.Optional(Type.Boolean()),
});
const response = Type.Object({
  ...MissionControlSnapshotSchema.properties,
  history: Type.Array(Type.Pick(RunBoardProjectionSchema, ['runId', 'title', 'state'])),
});

type DisplayLabel = (value: string | null, maxLength: number) => string | undefined;
type Audience = { tenantId: string; scopes?: ReadonlySet<string>; label?: DisplayLabel };

/** Use only bounded display labels from the authorized projection. */
function scopedLabels(services: Services): DisplayLabel {
  const credentialHashes = new Set(
    services.config.shared?.credentials.map(({ tokenHash }) => tokenHash),
  );
  return (value, maxLength) => {
    const label = value?.trim();
    if (
      !label ||
      label.length > maxLength ||
      !/^[\p{L}\p{N}][\p{L}\p{N} .,'_:/#-]*$/u.test(label) ||
      /(?:^|[\s:/])(?:~?\/|\.\.\/)|\/\.\.(?:\/|$)/.test(label) ||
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

function audience(services: Services, request: FastifyRequest): Audience {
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
    return {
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
  if (!runIdPattern.test(run.id)) return false;
  if (!viewer.scopes) {
    return !projectPath || resolve(projectPath) === resolve(run.workingContext.repoPath);
  }
  const shared = services.store.getSharedRun(viewer.tenantId, run.id);
  if (!shared || !viewer.scopes.has(shared.scopeId)) return false;
  const scope = services.store.getSharedScope(viewer.tenantId, shared.scopeId);
  return (
    !!scope?.enabled &&
    (!projectPath ||
      projectPath === `${scope.owner}/${scope.repository}` ||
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

function githubLinks(github: CrewBoardResponse['github']): CrewBoardResponse['github'] {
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
  return {
    repo,
    issueNumber: github.issueNumber,
    issueUrl: link('issues', github.issueNumber),
    prNumber: github.prNumber,
    prUrl: link('pull', github.prNumber),
  };
}

const waitLabels: Record<WaitDiagnostic['code'], string> = {
  none: 'Ready',
  waiting_on_planner: 'Waiting for the plan',
  waiting_on_github_author: 'Waiting for owner input',
  waiting_on_operator_triage: 'Waiting for triage',
  waiting_on_dependencies: 'Waiting for prerequisites',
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
  awaiting_owner_input: 'Waiting for owner input',
};

function publicWait(wait: WaitDiagnostic, labels: ReadonlyMap<string, string>): WaitDiagnostic {
  return {
    code: wait.code,
    detail: waitLabels[wait.code],
    ...(wait.dependencyIds ? { dependencyIds: safeTasks(wait.dependencyIds, labels) } : {}),
    ...(wait.remainingSeconds === undefined ? {} : { remainingSeconds: wait.remainingSeconds }),
  };
}

const taskLabels = (board: CrewBoardResponse) =>
  new Map(board.tasks.map(({ taskId }, index) => [taskId, `task-${index + 1}`]));
const safeTasks = (ids: string[], labels: ReadonlyMap<string, string>) =>
  ids.flatMap((id) => {
    const label = labels.get(id);
    return label ? [label] : [];
  });

function publicBoard(
  board: CrewBoardResponse,
  label?: DisplayLabel,
  labels = taskLabels(board),
): CrewBoardResponse {
  const github = githubLinks(board.github);
  return {
    runId: board.runId,
    sourceKind: board.sourceKind,
    title:
      label?.(board.title, 160) ??
      (github?.issueNumber ? `Issue #${github.issueNumber}` : runLabel(board.runId)),
    brief: '',
    state: board.state,
    bucket: board.bucket,
    stage: board.stage,
    ownerNeeded: board.ownerNeeded,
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
      findingsSummary: task.findingsSummary,
      decisionsCount: task.decisionsCount,
      reviewedSha: null,
      integratedSha: null,
      updatedAt: timestamp(task.updatedAt) ?? '',
    })),
    activeMembersCount: board.activeMembersCount,
    historicalMembersCount: board.historicalMembersCount,
    ...(board.tokenUsage !== undefined && { tokenUsage: board.tokenUsage }),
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
  return reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
}

export function registerMissionControlWebRoutes(app: FastifyInstance, services: Services): void {
  const onRequest = (request: FastifyRequest, reply: FastifyReply, done: () => void) => {
    request.correlationId = newCorrelationId();
    neverCache(reply);
    done();
  };
  app.get(WEB_PATH, { onRequest }, (_request, reply) =>
    reply
      .header('content-security-policy', csp)
      .header('referrer-policy', 'no-referrer')
      .type('text/html; charset=utf-8')
      .send(html),
  );

  app.get<{ Querystring: Static<typeof dataQuery> }>(
    `${WEB_PATH}/data`,
    {
      onRequest,
      schema: { querystring: dataQuery, response: { 200: response } },
    },
    (request) => {
      const viewer = audience(services, request);
      const { projectPath, history } = request.query;
      const { buckets, attentionCounts, generatedAt, contributorPool } =
        services.missionControl.getNow(viewer.tenantId, { projectPath }, viewer.scopes);
      const views = new Map<string, ReadonlyMap<string, string>>();
      const boards = (items: CrewBoardResponse[]) =>
        items
          .filter(({ runId }) => runIdPattern.test(runId))
          .map((board) => {
            const labels = taskLabels(board);
            views.set(board.runId, labels);
            return publicBoard(board, viewer.label, labels);
          });
      return {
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
    (request) => {
      const viewer = audience(services, request);
      const run = services.store.getCrewRun(viewer.tenantId, request.params.id);
      if (!run || !visibleRun(services, viewer, run, request.query.projectPath))
        throw new PostboxError('NOT_FOUND', 'run not found');
      return publicBoard(
        services.missionControl.getBoard(viewer.tenantId, run.id, viewer.scopes),
        viewer.label,
      );
    },
  );
}

const css = `
:root { color-scheme: dark; font: 15px/1.45 system-ui, sans-serif; background: #101419; color: #ecf1f8; --border: #2b3542; --surface: #171e28; --muted: #a9b6c5; --blue: #9dd0ff; --amber: #fac981; }
* { box-sizing: border-box; }
body { margin: 0 auto; padding: 24px; max-width: 1600px; }
h1, h2, h3, h4, p { margin: 0; }
h1 { font-size: clamp(1.65rem, 3vw, 2.35rem); letter-spacing: -.04em; }
h2 { font-size: 1.12rem; }
h3 { font-size: .875rem; }
h4 { font-size: .8rem; }
a { color: var(--blue); }
button, summary { cursor: pointer; }
button:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
button { color: inherit; font: inherit; }
.top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
.muted, .status { color: var(--muted); font-size: .85rem; }
.section { margin-top: 20px; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin: 8px 0 0; }
.metrics div, .contributor, .card { border: 1px solid var(--border); background: var(--surface); border-radius: 8px; padding: 10px 12px; }
.metrics dt { color: var(--muted); font-size: .85rem; }
.metrics dd { font-size: 1.25rem; font-variant-numeric: tabular-nums; margin: 0; }
.pool { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.contributor { min-width: min(220px, 100%); }
.contributor p + p { margin-top: 3px; }
.layout { display: grid; grid-template-columns: minmax(170px, 230px) minmax(0, 1fr); gap: 16px; margin-top: 24px; }
nav { border: 1px solid var(--border); border-radius: 10px; padding: 10px; align-self: start; }
nav section + section, nav details { margin-top: 14px; }
nav h2, nav summary { font-size: .9rem; padding: 4px; }
.run { border: 1px solid transparent; text-align: left; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px; width: 100%; background: transparent; border-radius: 6px; padding: 6px; }
.run:hover, .run[aria-current='true'] { background: var(--surface); border-color: var(--border); }
.tag { font-size: .74rem; border-radius: 4px; padding: 2px 5px; background: #26384d; color: #cee6ff; }
.amber { color: var(--amber); background: #3a2f23; }
.board-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-bottom: 4px; }
.wave { margin-top: 15px; }
.stages { display: grid; grid-template-columns: repeat(6, minmax(140px, 1fr)); gap: 7px; overflow-x: auto; margin-top: 6px; }
.stage { border-top: 2px solid #54708f; padding: 6px 1px; min-height: 55px; }
.stage h4 { padding-bottom: 6px; color: var(--muted); }
.card { padding: 7px; margin-bottom: 6px; }
.card p { margin-top: 4px; overflow-wrap: anywhere; }
.pills { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 6px; }
.step-timeline { margin-top: 4px; color: var(--muted); font-size: .8rem; }
.step-timeline summary { overflow-wrap: anywhere; }
.step-timeline ol { list-style: none; margin: 3px 0 0; padding: 0 0 0 8px; border-left: 1px solid var(--border); }
.step-timeline li { display: flex; flex-wrap: wrap; gap: 2px 6px; padding: 2px 0; overflow-wrap: anywhere; }
.step-timeline .step-category { text-transform: capitalize; }
.step-timeline .step-label { color: #ecf1f8; }
@media (max-width: 680px) { body { padding: 14px; } .layout { grid-template-columns: minmax(0, 1fr); } .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } nav { max-height: 45vh; overflow: auto; } }
`;

const script = `
'use strict';
const byId = (id) => document.getElementById(id);
const el = (tag, value, className) => {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
};
const stages = [['clarifying', 'Clarifying'], ['queued', 'Queued'], ['in_dev', 'In Dev'], ['in_review', 'Code Review'], ['in_qa', 'QA'], ['delivered', 'Delivered']];
const base = location.pathname.replace(/\\/$/, '');
const params = new URLSearchParams(location.search);
let selected = params.get('run');
let defaultSelected = false;
let busy = false;
let queued = false;
let timer;
let poolTimelines = new Map();
let boardTimelines = new Map();
const historyPanel = byId('history');
const keyFor = (value) => String(value).replaceAll('_', ' ');
const tag = (value, warning) => el('span', value, warning ? 'tag amber' : 'tag');
const silence = (pulse) => 'Silent ' + Math.floor(pulse.silentSeconds / 60) + 'm';
const tokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const cost = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6, useGrouping: false });
const link = (label, url) => {
  const a = el('a', label);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
};

function addUsagePills(target, usage) {
  if (!usage) return;
  target.append(tag(tokens.format(usage.totalTokens) + ' tokens'));
  if (usage.estimatedCostUsd !== null) target.append(tag('≈$' + cost.format(usage.estimatedCostUsd)));
}

function addPulsePills(target, pulse) {
  const active = pulse.activeSubagents;
  if (active > 0) target.append(tag(active + (active === 1 ? ' subagent' : ' subagents')));
  if (!pulse.recentSteps?.length && pulse.stepCount > 0) {
    target.append(tag(pulse.stepCount + (pulse.stepCount === 1 ? ' step' : ' steps')));
  }
  addUsagePills(target, pulse.tokenUsage);
}

function stepDuration(ms) {
  if (ms === null) return 'In progress';
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return Math.round(ms / 100) / 10 + 's';
  return Math.floor(ms / 60000) + 'm ' + Math.floor(ms / 1000 % 60) + 's';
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
    item.append(el('span', step.category, 'step-category'), el('span', step.label, 'step-label'), el('span', stepDuration(step.durationMs)));
    list.append(item);
  }
  details.append(el('summary', 'Live step timeline · ' + count + (count === 1 ? ' step' : ' steps')), list);
  current.set(key, details);
  target.append(details);
}

function selectRun(id) {
  if (id === selected) return;
  selected = id;
  const url = new URL(location.href);
  url.searchParams.set('run', id);
  window.history.replaceState(null, '', url);
  byId('board').replaceChildren(el('p', 'Loading run…', 'status'));
  void refresh();
}

function paintRuns(id, runs, attention) {
  const target = byId(id);
  const focused = document.activeElement?.dataset.runId;
  target.replaceChildren();
  if (!runs.length) target.append(el('p', 'No runs', 'muted'));
  for (const run of runs) {
    const button = el('button', undefined, 'run');
    button.type = 'button';
    button.dataset.runId = run.runId;
    if (run.runId === selected) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => selectRun(run.runId));
    button.append(el('span', run.title), tag(attention ? (run.ownerNeeded ? 'Needs Author' : 'Needs Triage') : keyFor(run.state), attention));
    target.append(button);
    if (focused === run.runId) button.focus();
  }
}

function paintPool(nodes) {
  const pool = byId('pool');
  const timelines = new Map();
  pool.replaceChildren();
  if (!nodes.length) pool.append(el('p', 'No active contributors', 'muted'));
  for (const node of nodes) {
    const row = el('article', undefined, 'contributor');
    row.append(el('h3', '@' + (node.githubLogin || node.userId)), el('p', [node.hostLabel, node.providers.join(', ') || 'Provider unavailable', node.busySlots + '/' + node.maxSlots + ' busy'].join(' · '), 'muted'));
    if (node.state === 'paused_limit') row.append(tag('Hibernating', true));
    for (const [index, slot] of node.activeAssignments.entries()) {
      const pulse = slot.pulse;
      const activity = el('p', [slot.taskId?.replace('task-', 'Task '), pulse.summary || keyFor(pulse.phase)].filter(Boolean).join(' · '));
      if (pulse.isSilent) activity.append(' ', tag(silence(pulse), true));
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

function paintBoard(board) {
  const target = byId('board');
  const timelines = new Map();
  const heading = el('header', undefined, 'board-title');
  heading.append(el('h2', board.title), tag(keyFor(board.state), board.bucket === 'needs_attention'));
  addUsagePills(heading, board.tokenUsage);
  if (board.github?.issueUrl) heading.append(link('GitHub issue #' + board.github.issueNumber, board.github.issueUrl));
  if (board.github?.prUrl) heading.append(link('PR #' + board.github.prNumber, board.github.prUrl));
  const waveLabel = board.totalWaves ? 'Wave ' + board.currentWave + ' of ' + board.totalWaves : 'Awaiting plan';
  const horizon = board.horizon.calibrating ? ' (calibrating)' : board.horizon.estimatedRemainingSeconds > 0 ? ' · about ' + Math.ceil(board.horizon.estimatedRemainingSeconds / 60) + ' min remaining' : '';
  const progress = el('p', waveLabel + horizon, 'muted');
  if (board.historicalMembersCount) progress.append(' ', tag('+' + board.historicalMembersCount + ' finished'));
  target.replaceChildren(heading, progress);
  const names = new Map(board.tasks.map((task) => [task.taskId, task.title]));
  const delivered = new Set(board.tasks.filter((task) => task.stage === 'delivered').map((task) => task.taskId));
  const medians = new Map(board.horizon.stageTelemetry.filter((stage) => stage.sampleCount >= 3).map((stage) => [stage.stage, stage.medianSeconds]));
  const waves = new Map();
  for (const task of board.tasks) {
    if (!waves.has(task.waveIndex)) waves.set(task.waveIndex, []);
    waves.get(task.waveIndex).push(task);
  }
  if (!waves.size) target.append(el('p', 'Waiting for the task plan.', 'muted'));
  for (const [wave, tasks] of [...waves].sort((a, b) => a[0] - b[0])) {
    const waveSection = el('section', undefined, 'wave');
    const columns = el('div', undefined, 'stages');
    waveSection.append(el('h3', 'Wave ' + wave + ' of ' + board.totalWaves), columns);
    for (const [key, label] of stages) {
      const stage = el('section', undefined, 'stage');
      stage.append(el('h4', label));
      const median = medians.get(key);
      if (median != null) stage.append(el('p', (median < 60 ? median + 's' : Math.ceil(median / 60) + ' min') + ' median', 'muted'));
      for (const task of tasks.filter((item) => item.stage === key)) {
        const card = el('article', undefined, 'card');
        card.append(el('h4', task.title), el('p', 'Attempt ' + (task.attempt + 1) + '/' + task.maxAttempts, 'muted'));
        const dependencies = task.waitDiagnostic?.dependencyIds || task.dependsOn.filter((id) => !delivered.has(id));
        if (dependencies?.length) {
          card.append(el('p', 'Waiting for ' + dependencies.map((id) => names.get(id)).filter(Boolean).join(', '), 'muted'));
        } else if (task.waitDiagnostic) {
          card.append(el('p', task.waitDiagnostic.detail, 'muted'));
        }
        const pills = el('div', undefined, 'pills');
        for (const severity of ['p1', 'p2', 'p3']) {
          const count = task.findingsSummary[severity];
          if (count) pills.append(tag(severity.toUpperCase() + ' ' + count, severity === 'p1'));
        }
        if (task.decisionsCount) pills.append(tag(task.decisionsCount + (task.decisionsCount === 1 ? ' decision' : ' decisions')));
        const pulse = task.assignee?.pulse;
        if (pulse?.isSilent) pills.append(tag(silence(pulse), true));
        if (pulse) addPulsePills(pills, pulse);
        if (pills.childElementCount) card.append(pills);
        if (pulse) {
          const key = JSON.stringify([board.runId, task.taskId, task.attempt, task.assignee.actorId]);
          addStepTimeline(card, pulse, key, boardTimelines, timelines);
        }
        stage.append(card);
      }
      columns.append(stage);
    }
    target.append(waveSection);
  }
  boardTimelines = timelines;
}

async function load(path, query) {
  const result = await fetch(base + path + '?' + query.toString(), { cache: 'no-store' });
  if (!result.ok) throw new Error(String(result.status));
  return result.json();
}

async function refresh() {
  if (busy) { queued = true; return; }
  busy = true;
  clearTimeout(timer);
  const query = new URLSearchParams();
  if (params.has('projectPath')) query.set('projectPath', params.get('projectPath'));
  const dataQuery = new URLSearchParams(query);
  if (historyPanel.open) dataQuery.set('history', 'true');
  try {
    const snapshot = await load('/data', dataQuery);
    const groups = snapshot.buckets;
    const visible = [...groups.needsAttention, ...groups.active, ...groups.recentCompleted];
    if (!selected && !defaultSelected && visible.length) {
      selected = visible[0].runId;
      defaultSelected = true;
    }
    for (const [id, field] of [['author-count', 'needsAuthor'], ['triage-count', 'needsTriage'], ['silent-count', 'silentSlots'], ['quota-count', 'hibernatingSlots']]) {
      byId(id).textContent = snapshot.attentionCounts[field];
    }
    paintPool(snapshot.contributorPool);
    paintRuns('attention', groups.needsAttention, true);
    paintRuns('running', groups.active);
    paintRuns('finished', groups.recentCompleted);
    byId('history-count').textContent = 'History (' + groups.historyCount + ')';
    if (historyPanel.open && dataQuery.has('history')) paintRuns('archive', snapshot.history);
    byId('status').textContent = 'Updated ' + new Date(snapshot.generatedAt).toLocaleTimeString();
    const opened = selected;
    if (opened) {
      const listed = visible.find((item) => item.runId === opened);
      const board = listed || await load('/runs/' + encodeURIComponent(opened) + '/board', query);
      if (opened === selected) paintBoard(board);
    } else {
      byId('board').replaceChildren(el('p', 'Select a run to inspect its pipeline.', 'status'));
    }
  } catch (error) {
    if (error.message === '404') byId('board').replaceChildren(el('p', 'Run unavailable for this view.', 'status'));
    else byId('status').textContent = 'Could not refresh Mission Control. Retrying…';
  } finally {
    busy = false;
    const delay = queued ? 0 : 3000;
    queued = false;
    timer = setTimeout(refresh, delay);
  }
}
historyPanel.addEventListener('toggle', () => { if (historyPanel.open) void refresh(); });
void refresh();
`;

const hash = (source: string) => createHash('sha256').update(source).digest('base64');
const csp = `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(css)}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Postbox Mission Control</title>
<style>${css}</style>
</head>
<body>
<header class="top"><h1>Mission Control</h1><p id="status" class="status" role="status">Connecting…</p></header>
<section class="section" aria-labelledby="now-heading">
<h2 id="now-heading">Now Pulse</h2>
<dl class="metrics">
<div><dt>Needs Author</dt><dd id="author-count">—</dd></div>
<div><dt>Needs Triage</dt><dd id="triage-count">—</dd></div>
<div><dt>Silent Slots</dt><dd id="silent-count">—</dd></div>
<div><dt>Hibernating Slots</dt><dd id="quota-count">—</dd></div>
</dl>
</section>
<section class="section" aria-labelledby="pool-heading"><h2 id="pool-heading">Live Contributor Pool</h2><div id="pool" class="pool"></div></section>
<div class="layout">
<nav aria-label="Crew runs">
<section><h2>Needs Attention</h2><div id="attention"></div></section>
<section><h2>Running</h2><div id="running"></div></section>
<section><h2>Recently Finished (24h)</h2><div id="finished"></div></section>
<details id="history"><summary id="history-count">History</summary><div id="archive"></div></details>
</nav>
<main id="board" aria-label="Stage and wave pipeline"><p class="status">Loading runs…</p></main>
</div>
<script>${script}</script>
</body>
</html>`;
