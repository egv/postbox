import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plannerCoordinationResponseSchema } from '../../contracts/pact-contracts';
import { PEER_RELATION_KINDS } from '../../domain/cross-crew';
import {
  InvalidProviderOutcome,
  isCoordination,
  isReview,
  parseOutcomeJson,
  readTokenUsage,
  record,
  sessionId,
  StreamingDriver,
  validatedOutcome,
} from './runtime';
import type { NativeStepUpdate, StreamEvent } from './runtime';
import type { ProviderDriverOptions, ProviderTurnRequest } from './types';

const endedAgentStates = new Set(['interrupted', 'completed', 'errored', 'shutdown', 'not_found']);

const CODEX_PLANNER_DIRECTIVE =
  'Codex structured output directive: for this planning turn, return ONLY a single closed JSON object with exact keys "tasks", "territory", "contracts", and "peerRelations" — no surrounding prose and no extra or authority keys. Every "tasks" item must include all 9 required non-null fields ("key", "title", "description", "dependsOn", "substantial", "integration", "role", "capabilities", "reviewCapabilities") plus "territory", "contracts", and "peerRelations". Use null for omitted optional "territory", "contracts", or "peerRelations" fields, and use [] only when explicitly declaring an empty list. Every "peerRelations" item must include required non-null "kind" ("sequence", "deduplicate", "partition", or "shared_contract") and "targetRunId", plus nullable "taskKeys", "upstreamTaskId", "gitMode" ("wait_only" or "rebase_onto_peer"), "reason", "territory", and "contracts".';

const CODEX_OBSERVATION_ENVELOPE_DIRECTIVE =
  'Codex structured output envelope: for this child-result observation turn, return ONLY a single JSON object wrapping your decision as {"decision":{"action":"no_action"}} or {"decision":{"action":"request_change","classification":"in_scope_prerequisite","reason":"<concise reason grounded only in bounded facts>"}}. Do not return a flat decision object, do not return a plan, and do not add extra keys outside or inside "decision". Follow the observation decision and evidence rules below:';

const CODEX_COORDINATION_DIRECTIVE =
  'Codex structured output directive: for this coordination turn, return ONLY a single closed JSON object with exact keys "action", "proposal", and "escalation". Choose "accept", "reject", "counter", or "escalate". Supply proposal only for counter and escalation only for escalate; use null otherwise. Follow the supplied pact-response schema for proposal kinds and terms. Use null for omitted optional dependencies, upstreamTaskId, or partition taskIds; preserve explicit empty arrays. Return only the pact decision and permitted terms. Execution identity, credentials, lease tokens, participant binding, request IDs, and pact state belong to the runner and must never appear in the response.';

const CODEX_BULLETIN_DIRECTIVE =
  'Codex structured output directive: for this bulletin coordination turn, return ONLY the closed JSON object {"action":"no_action"}. Observe the supplied bulletin batch. Execution identity, credentials, lease tokens, request IDs, and batch identity belong to the runner and must never appear in the response.';

const CODEX_QA_REPORT_DIRECTIVE =
  'Codex structured output directive: for this QA turn, return ONLY a single closed JSON object with exact keys "verdict" ("QA_PASS" or "QA_FAIL"), "criteriaChecks", "commandEvidence", and "findings" — no surrounding prose and no extra or authority keys. Every criteriaChecks item must include "criterion" (string), "passed" (boolean), and "evidence" (string). Every commandEvidence item must include "command" (string), "exitCode" (integer), and "evidence" (string). Every findings item must include "id" (string), "severity" ("P1"|"P2"|"P3"), "filePath" (string or null), "line" (integer >= 1 or null), "inDiff" (boolean), "title" (string), and "detail" (string), even for QA_FAIL. Preserve the genuine verdict, failed commands/criteria, and substantive findings intact, grounded strictly in real evidence — no defaults, invented evidence, dropped failures, pass coercion, provider-supplied authority fields, or retries. Record only authoritative verification commands in commandEvidence (exclude ad hoc exploratory rg/grep/diff probes whose exitCode 1 merely reflects no matches or expected text differences, while never dropping genuine verification failures).';

const OPTIONAL_DECLARATION_KEYS = ['territory', 'contracts', 'peerRelations'] as const;
const OPTIONAL_PEER_RELATION_KEYS = [
  'taskKeys',
  'upstreamTaskId',
  'gitMode',
  'reason',
  'territory',
  'contracts',
] as const;

function isCodexChildObservation(turn: ProviderTurnRequest): boolean {
  return turn.role === 'planner' && !isCoordination(turn) && turn.allowNoAction === true;
}

function isCodexOrdinaryPlanner(turn: ProviderTurnRequest): boolean {
  return turn.role === 'planner' && !isCoordination(turn) && !isCodexChildObservation(turn);
}

function codexPlannerPrompt(prompt: string): string {
  return `${CODEX_PLANNER_DIRECTIVE}\n\n${prompt}`;
}

function codexObservationPrompt(prompt: string): string {
  return `${CODEX_OBSERVATION_ENVELOPE_DIRECTIVE}\n\n${prompt}`;
}

function codexQaPrompt(prompt: string): string {
  return `${CODEX_QA_REPORT_DIRECTIVE}\n\n${prompt}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(obj, key));
}

function isNonBlankString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= maxLength && /\S/.test(value)
  );
}

function withoutOptionalNulls(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...source };
  for (const key of keys) {
    if (Object.hasOwn(copy, key) && copy[key] === null) delete copy[key];
  }
  return copy;
}

function normalizePeerRelations(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map((item) =>
        isPlainObject(item) ? withoutOptionalNulls(item, OPTIONAL_PEER_RELATION_KEYS) : item,
      )
    : value;
}

function normalizeCodexPlannerOutcome(outcome: Record<string, unknown>): Record<string, unknown> {
  const normalized = withoutOptionalNulls(outcome, OPTIONAL_DECLARATION_KEYS);
  if (Array.isArray(normalized.tasks)) {
    normalized.tasks = normalized.tasks.map((item) => {
      if (!isPlainObject(item)) return item;
      const task = withoutOptionalNulls(item, OPTIONAL_DECLARATION_KEYS);
      if (Object.hasOwn(task, 'peerRelations')) {
        task.peerRelations = normalizePeerRelations(task.peerRelations);
      }
      return task;
    });
  }
  if (Object.hasOwn(normalized, 'peerRelations')) {
    normalized.peerRelations = normalizePeerRelations(normalized.peerRelations);
  }
  return normalized;
}

/** Remove only pact fields made nullable by Codex's all-properties-required wire format. */
function normalizeCodexPactOutcome(value: unknown): Record<string, unknown> {
  const parsed = parseOutcomeJson(value);
  if (!isPlainObject(parsed))
    throw new InvalidProviderOutcome('codex did not return a structured planner outcome');
  const outcome = withoutOptionalNulls(parsed, ['proposal', 'escalation']);
  const proposal = outcome.proposal;
  if (!isPlainObject(proposal) || !isPlainObject(proposal.terms)) return outcome;
  let terms = { ...proposal.terms };
  if (proposal.kind === 'deduplicate') terms = withoutOptionalNulls(terms, ['dependencies']);
  if (
    (proposal.kind === 'sequence' || proposal.kind === 'deduplicate') &&
    Array.isArray(terms.dependencies)
  ) {
    terms.dependencies = terms.dependencies.map((item) =>
      isPlainObject(item) ? withoutOptionalNulls(item, ['upstreamTaskId']) : item,
    );
  }
  if (proposal.kind === 'partition' && Array.isArray(terms.partitions)) {
    terms.partitions = terms.partitions.map((item) =>
      isPlainObject(item) ? withoutOptionalNulls(item, ['taskIds']) : item,
    );
  }
  return { ...outcome, proposal: { ...proposal, terms } };
}

function unwrapCodexObservationOutcome(value: unknown): Record<string, unknown> {
  const invalid = () =>
    new InvalidProviderOutcome('codex did not return a structured planner outcome');
  const parsed = parseOutcomeJson(value);
  if (!isPlainObject(parsed)) throw invalid();
  const outerKeys = Object.keys(parsed);
  if (outerKeys.length !== 1 || outerKeys[0] !== 'decision' || !Object.hasOwn(parsed, 'decision'))
    throw invalid();
  const decision = parsed.decision;
  if (!isPlainObject(decision)) throw invalid();
  const keys = Object.keys(decision);
  if (
    keys.length === 1 &&
    keys[0] === 'action' &&
    Object.hasOwn(decision, 'action') &&
    decision.action === 'no_action'
  ) {
    return { action: 'no_action' };
  }
  if (
    keys.length === 3 &&
    Object.hasOwn(decision, 'action') &&
    Object.hasOwn(decision, 'classification') &&
    Object.hasOwn(decision, 'reason') &&
    decision.action === 'request_change' &&
    decision.classification === 'in_scope_prerequisite' &&
    typeof decision.reason === 'string' &&
    decision.reason.trim().length > 0 &&
    decision.reason.length <= 2048
  ) {
    return {
      action: 'request_change',
      classification: 'in_scope_prerequisite',
      reason: decision.reason,
    };
  }
  throw invalid();
}

function validateCodexQaOutcome(value: unknown): Record<string, unknown> {
  const invalid = () => new InvalidProviderOutcome('codex did not return a structured qa outcome');
  const parsed = parseOutcomeJson(value);
  if (!isPlainObject(parsed)) throw invalid();
  if (!hasExactKeys(parsed, ['verdict', 'criteriaChecks', 'commandEvidence', 'findings']))
    throw invalid();
  const { verdict, criteriaChecks, commandEvidence, findings } = parsed;
  if (verdict !== 'QA_PASS' && verdict !== 'QA_FAIL') throw invalid();
  if (!Array.isArray(criteriaChecks) || criteriaChecks.length > 100) throw invalid();
  if (!Array.isArray(commandEvidence) || commandEvidence.length > 32) throw invalid();
  if (!Array.isArray(findings) || findings.length > 100) throw invalid();

  for (const item of criteriaChecks) {
    if (
      !isPlainObject(item) ||
      !hasExactKeys(item, ['criterion', 'passed', 'evidence']) ||
      !isNonBlankString(item.criterion, 2048) ||
      typeof item.passed !== 'boolean' ||
      !isNonBlankString(item.evidence, 8192)
    ) {
      throw invalid();
    }
  }
  for (const item of commandEvidence) {
    if (
      !isPlainObject(item) ||
      !hasExactKeys(item, ['command', 'exitCode', 'evidence']) ||
      !isNonBlankString(item.command, 2048) ||
      typeof item.exitCode !== 'number' ||
      !Number.isInteger(item.exitCode) ||
      !isNonBlankString(item.evidence, 8192)
    ) {
      throw invalid();
    }
  }
  for (const item of findings) {
    if (
      !isPlainObject(item) ||
      !hasExactKeys(item, ['id', 'severity', 'filePath', 'line', 'inDiff', 'title', 'detail']) ||
      !isNonBlankString(item.id, 128) ||
      (item.severity !== 'P1' && item.severity !== 'P2' && item.severity !== 'P3') ||
      (item.filePath !== null && !isNonBlankString(item.filePath, 4096)) ||
      (item.line !== null &&
        (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1)) ||
      typeof item.inDiff !== 'boolean' ||
      !isNonBlankString(item.title, 200) ||
      !isNonBlankString(item.detail, 8192)
    ) {
      throw invalid();
    }
  }
  return validatedOutcome('codex', 'qa', parsed, false);
}

function readCodexTurn() {
  // An item can finish after launching a child that is still running. Correlate
  // the child's state by its thread ID, independently of the tool call's ID.
  const activeAgents = new Map<string, string>();
  let agentSequence = 0;
  function collabSteps(item: Record<string, unknown>, completed: boolean): NativeStepUpdate[] {
    const states = record(item.agents_states) ?? {};
    const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
    const steps: NativeStepUpdate[] = [];
    for (const rawId of new Set([...receivers, ...Object.keys(states)])) {
      const child = sessionId(rawId);
      if (!child) continue;
      const status = record(states[child])?.status;
      const existing = activeAgents.get(child);
      const ended = typeof status === 'string' && endedAgentStates.has(status);
      const closed = completed && item.tool === 'close_agent' && item.status !== 'failed';
      if (ended || closed) {
        if (existing) {
          steps.push({ action: 'complete', id: existing });
          activeAgents.delete(child);
        }
      } else if (
        !existing &&
        (status === 'running' ||
          status === 'pending_init' ||
          (completed && item.tool === 'spawn_agent' && item.status !== 'failed'))
      ) {
        const id = 'codex-agent:' + ++agentSequence;
        activeAgents.set(child, id);
        steps.push({ action: 'start', id, input: { kind: 'subagent_start' } });
      }
    }
    return steps;
  }

  return (event: Record<string, unknown>): StreamEvent | undefined => {
    switch (event.type) {
      case 'thread.started':
        return { sessionId: event.thread_id };
      case 'turn.completed':
      case 'turn.failed': {
        const sample = readTokenUsage(event.usage, event.total_cost_usd);
        return {
          terminal: event.type === 'turn.completed' ? 'success' : 'failure',
          diagnostic: event.type === 'turn.failed' ? event : undefined,
          usage: sample && { sample, mode: 'cumulative' },
        };
      }
      case 'error':
      case 'rate_limits':
        return { diagnostic: event };
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = record(event.item);
        if (!item || typeof item.type !== 'string') return;
        const completed = event.type === 'item.completed';
        if (item.type === 'agent_message')
          return { progress: true, output: completed ? item.text : undefined };
        if (item.type === 'collab_tool_call')
          return { progress: true, steps: collabSteps(item, completed) };
        if (item.type === 'error' || item.type === 'todo_list') return { progress: true };

        const id = sessionId(item.id) ?? undefined;
        if (event.type === 'item.updated' && !id) return { progress: true };
        const input = {
          toolName: item.type === 'mcp_tool_call' ? item.tool : item.type,
          command: item.command ?? record(item.arguments)?.command,
        };
        return { progress: true, steps: [{ action: completed ? 'complete' : 'start', id, input }] };
      }
    }
  };
}

function closed(properties: Record<string, unknown>) {
  return {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

function nullable(schema: Record<string, unknown>) {
  return { anyOf: [schema, { type: 'null' }] };
}

/** Codex supports a closed, all-required wire shape; runtime enforces pact conditionals. */
function codexPactSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema.type === 'object') {
    const required = schema.required as string[];
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    return closed(
      Object.fromEntries(
        Object.entries(properties).map(([key, value]) => {
          const field = codexPactSchema(value);
          return [key, required.includes(key) ? field : nullable(field)];
        }),
      ),
    );
  }
  const alternatives = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(alternatives)) return { anyOf: alternatives.map(codexPactSchema) };
  if (schema.const !== undefined) return { type: schema.type, enum: [schema.const] };
  if (schema.type === 'array')
    return { ...schema, items: codexPactSchema(schema.items as Record<string, unknown>) };
  const wireSchema = { ...schema };
  // Pact patterns use lookaround, which Codex rejects. Keep full string checks in runtime.
  if (schema.type === 'string') delete wireSchema.pattern;
  return wireSchema;
}

async function writeOutputSchemaArgs(args: string[], prefix: string, schema: unknown) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const path = join(dir, 'schema.json');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(path, JSON.stringify(schema), { flag: 'wx', mode: 0o600 });
    return { args: [...args, '--output-schema', path, '-'], cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// Constrain the wire shape only. The runner still checks the full proposal
// contract and DAG before submitting it. Keep this in the standalone bundle.
function plannerArgs(args: string[], allowNoAction = false) {
  const text = { type: 'string' };
  const list = { type: 'array', items: text };
  const flag = { type: 'boolean' };
  const contracts = { type: 'array', items: text, maxItems: 32 };
  const peerRelation = closed({
    kind: { type: 'string', enum: [...PEER_RELATION_KINDS] },
    targetRunId: text,
    taskKeys: nullable({ type: 'array', items: text, maxItems: 100 }),
    upstreamTaskId: nullable(text),
    gitMode: nullable({ type: 'string', enum: ['wait_only', 'rebase_onto_peer'] }),
    reason: nullable(text),
    territory: nullable(list),
    contracts: nullable(contracts),
  });
  const declarations = {
    territory: nullable(list),
    contracts: nullable(contracts),
    peerRelations: nullable({ type: 'array', items: peerRelation }),
  };
  const task = closed({
    key: text,
    title: text,
    description: text,
    dependsOn: list,
    substantial: flag,
    integration: flag,
    role: { type: 'string', enum: ['worker', 'dev'] },
    capabilities: list,
    reviewCapabilities: list,
    ...declarations,
  });
  const planSchema = closed({
    tasks: { type: 'array', items: task, minItems: 1, maxItems: 100 },
    ...declarations,
  });
  const observationSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['decision'],
    properties: {
      decision: {
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: { action: { type: 'string', enum: ['no_action'] } },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['action', 'classification', 'reason'],
            properties: {
              action: { type: 'string', enum: ['request_change'] },
              classification: { type: 'string', enum: ['in_scope_prerequisite'] },
              reason: text,
            },
          },
        ],
      },
    },
  };
  const schema = allowNoAction ? observationSchema : planSchema;
  return writeOutputSchemaArgs(args, 'postbox-plan-', schema);
}

// Constrain the QA wire shape to a closed object matching shared-schema.ts's
// required report fields without provider-supplied authority fields.
function qaArgs(args: string[]) {
  const text = { type: 'string' };
  const flag = { type: 'boolean' };
  const schema = closed({
    verdict: { type: 'string', enum: ['QA_PASS', 'QA_FAIL'] },
    criteriaChecks: {
      type: 'array',
      items: closed({ criterion: text, passed: flag, evidence: text }),
      maxItems: 100,
    },
    commandEvidence: {
      type: 'array',
      items: closed({ command: text, exitCode: { type: 'integer' }, evidence: text }),
      maxItems: 32,
    },
    findings: {
      type: 'array',
      items: closed({
        id: text,
        severity: { type: 'string', enum: ['P1', 'P2', 'P3'] },
        filePath: nullable(text),
        line: nullable({ type: 'integer', minimum: 1 }),
        inDiff: flag,
        title: text,
        detail: text,
      }),
      maxItems: 100,
    },
  });
  return writeOutputSchemaArgs(args, 'postbox-qa-', schema);
}

export class CodexDriver extends StreamingDriver {
  constructor(options: ProviderDriverOptions = {}) {
    super(
      {
        id: 'codex',
        command: 'codex',
        args: (turn, resume, cwd) => {
          if (resume)
            return [
              'exec',
              '--cd',
              cwd,
              '--sandbox',
              'workspace-write',
              'resume',
              '--json',
              '--',
              resume,
              '-',
            ];
          const args = [
            'exec',
            '--json',
            '--sandbox',
            isReview(turn) ? 'read-only' : 'workspace-write',
          ];
          if (turn.role !== 'worker') args.push('--ephemeral');
          return isCoordination(turn)
            ? writeOutputSchemaArgs(
                args,
                'postbox-coordination-',
                codexPactSchema(plannerCoordinationResponseSchema(turn.coordinationKind)),
              )
            : turn.role === 'planner'
              ? plannerArgs(args, isCodexChildObservation(turn))
              : turn.role === 'qa'
                ? qaArgs(args)
                : [...args, '-'];
        },
        prompt: (turn) =>
          isCoordination(turn)
            ? `${turn.coordinationKind === 'bulletin' ? CODEX_BULLETIN_DIRECTIVE : CODEX_COORDINATION_DIRECTIVE}\n\n${turn.prompt}`
            : isCodexChildObservation(turn)
              ? codexObservationPrompt(turn.prompt)
              : isCodexOrdinaryPlanner(turn)
                ? codexPlannerPrompt(turn.prompt)
                : turn.role === 'qa'
                  ? codexQaPrompt(turn.prompt)
                  : turn.prompt,
        validateOutcome: (turn, value) =>
          turn.mode === 'coordination'
            ? validatedOutcome(
                'codex',
                turn.role,
                turn.coordinationKind === 'bulletin' ? value : normalizeCodexPactOutcome(value),
                false,
                turn.mode,
                turn.coordinationKind,
              )
            : isCodexChildObservation(turn)
              ? validatedOutcome('codex', 'planner', unwrapCodexObservationOutcome(value), true)
              : isCodexOrdinaryPlanner(turn)
                ? normalizeCodexPlannerOutcome(validatedOutcome('codex', 'planner', value, false))
                : turn.role === 'qa'
                  ? validateCodexQaOutcome(value)
                  : validatedOutcome(
                      'codex',
                      turn.role,
                      value,
                      turn.allowNoAction,
                      turn.mode,
                      turn.coordinationKind,
                    ),
        read: readCodexTurn,
      },
      options,
    );
  }
}
