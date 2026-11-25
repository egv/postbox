import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { Static } from '@sinclair/typebox';
import {
  OrdinaryChallengeSchema,
  OrdinaryExecutionSchema,
  OrdinaryFinishSchema,
  OrdinaryProgressSchema,
  OrdinaryReconcileSchema,
  OrdinaryStartSchema,
  OrdinaryStopSchema,
  type OrdinaryExecution,
  type OrdinarySeat,
} from '../../specs/031-advisor-council/ordinary-schemas';
import {
  AdvisorProfileSchema,
  FollowupSchema,
  Pass1Schema,
  type AdvisorProfile,
  type Preparation,
} from '../../specs/031-advisor-council/schemas';
import {
  ANALYSIS_GUARDRAIL,
  buildChallengePacket,
  checked,
  validateFollowup,
  validatePass1,
  validateSynthesis,
  type ConsultationRecord,
} from '../domain/consultation';
import {
  terminal,
  type DispatchIntent,
  type OrdinaryCatalog,
  type OrdinaryConsultationRuntime,
  type OrdinaryRecord,
  type OrdinarySnapshot,
  type OrdinaryTarget,
} from '../domain/ordinary-consultation';
import { PostboxError } from '../domain/errors';
import type { Clock } from '../domain/clock';
import type { Caller } from '../domain/types';
import type { ProjectConfigService } from './project-config';
import { canonicalCrewPayload, type Store } from '../store/store';

export const unavailable =
  'SDK 0.6.132 ordinary consultation adapter unavailable. Configure the embedded engine host binding and enable ordinary spawning.';
const conflict = (reason: string): never => {
  throw new PostboxError('CONFLICT', reason);
};
const invalid = (reason: string): never => {
  throw new PostboxError('INVALID_BODY', reason);
};
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const fingerprint = (op: string, input: unknown) =>
  createHash('sha256')
    .update(canonicalCrewPayload([op, input]))
    .digest('hex');
const phaseOf = (record: OrdinaryRecord, seatKey: string) =>
  record.intents.find((intent) => intent.pass === record.view.pass && intent.seatKey === seatKey)!;
const bySeat = (record: OrdinaryRecord, key: string) =>
  record.view.roster.find((seat) => seat.key === key)!;
const outstandingReads = new Set<string>();
const outstandingControls = new Set<string>();
const leaseDurationMs = 60_000;

async function bounded<T>(task: Promise<T>, ms: number, abort?: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new PostboxError('CONFLICT', 'ordinary runtime timed out'));
          abort?.abort();
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function read<T>(
  key: string,
  operation: (signal: AbortSignal, deadlineAtMs: number) => Promise<T>,
): Promise<T> {
  if (outstandingReads.has(key) || outstandingReads.size >= 8)
    return conflict('ordinary runtime read already outstanding');
  const abort = new AbortController();
  const deadlineAtMs = performance.now() + 5000;
  outstandingReads.add(key);
  const task = Promise.resolve()
    .then(() => operation(abort.signal, deadlineAtMs))
    .finally(() => outstandingReads.delete(key));
  return bounded(task, 5000, abort);
}
function diagnostic(view: OrdinaryExecution, message: string) {
  if (
    view.diagnostics.length < 32 &&
    !view.diagnostics.includes(message) &&
    bytes([...view.diagnostics, message]) <= 16384
  )
    view.diagnostics.push(message);
}
function settle(view: OrdinaryExecution) {
  if (terminal(view)) return;
  const statuses = view.roster.map((seat) => seat.status);
  if (statuses.includes('uncertain')) view.status = 'uncertain';
  else if (view.stopRequested)
    view.status = statuses.every((status) => ['stopped', 'not_started'].includes(status))
      ? 'stopped'
      : 'stopping';
  else if (statuses.every((status) => ['answered', 'failed', 'not_started'].includes(status))) {
    view.status = statuses.includes('answered') ? 'awaiting_mediator' : 'failed';
    if (statuses.some((status) => status !== 'answered'))
      diagnostic(view, 'Degraded consultation: one or more seats supplied no valid answer.');
  } else view.status = 'running';
}
function requestStop(record: OrdinaryRecord) {
  if (terminal(record.view)) return false;
  let changed = !record.view.stopRequested;
  record.view.stopRequested = true;
  for (const seat of record.view.roster) {
    const intent = phaseOf(record, seat.key);
    if (intent.phase === 'reserved') {
      intent.phase = 'not_started';
      changed = true;
    }
    if (seat.status === 'stopped') continue;
    const prior = seat.status;
    if (intent.phase === 'not_started') seat.status = seat.threadId ? 'running' : 'not_started';
    else if (intent.phase === 'acknowledged') seat.status = 'running';
    changed ||= seat.status !== prior;
  }
  return changed;
}
function interrupt(record: OrdinaryRecord) {
  let changed = false;
  for (const seat of record.view.roster) {
    const intent = phaseOf(record, seat.key);
    if (intent.phase === 'reserved') {
      intent.phase = 'not_started';
      seat.status = record.view.stopRequested && seat.threadId ? 'running' : 'not_started';
      changed = true;
    }
    if (intent.phase === 'dispatching') {
      intent.phase = 'unknown';
      seat.status = 'uncertain';
      changed = true;
    }
  }
  return changed;
}
function replay(record: OrdinaryRecord, key: string, hash: string) {
  const receipt = record.receipts.find((item) => item.key === key);
  if (receipt && receipt.hash !== hash) return conflict('ordinary command key payload changed');
  return Boolean(receipt);
}
function namedProfiles(prep: Preparation) {
  return prep.selection.profiles.filter(
    (item) => item.provenance === 'explicit' || item.provenance === 'configured',
  );
}
function choose(
  prep: Preparation,
  catalog: OrdinaryCatalog,
  named: ReturnType<typeof namedProfiles>,
) {
  const diagnostics: string[] = [];
  if (!named.length && !catalog.defaults)
    return invalid('Configure an explicit advisor profile; no usable project defaults.');
  const options = named.length ? named : [{ key: 'default', profile: catalog.defaults! }];
  const roster: OrdinarySeat[] = [];
  const dispatchProfiles: AdvisorProfile[] = [];
  for (const option of options) {
    const profile = checked(AdvisorProfileSchema, option.profile, 65536);
    const provider = catalog.providers.find((item) => item.providerId === profile.provider);
    if (provider?.availability === 'unavailable') {
      diagnostics.push(option.key + ': provider unavailable.');
      continue;
    }
    if (provider?.availability !== 'available')
      diagnostics.push(option.key + ': provider availability unknown.');
    if (!named.length) {
      const levels =
        provider?.models.find((model) => model.model === profile.model)?.reasoningLevels ?? [];
      const effort = ['max', 'xhigh', 'high'].find((level) => levels.includes(level));
      if (!effort)
        diagnostics.push(
          'No catalog-confirmed high effort; using remembered default ' +
            profile.reasoningLevel +
            '.',
        );
      else if (effort !== profile.reasoningLevel) {
        diagnostics.push(
          'Dispatching ' +
            effort +
            ' effort in place of remembered default ' +
            profile.reasoningLevel +
            '.',
        );
        profile.reasoningLevel = effort;
      }
    }
    dispatchProfiles.push(profile);
    roster.push({
      key: option.key,
      token: randomUUID(),
      status: 'pending',
      threadId: null,
      providerId: null,
      model: null,
      reasoningLevel: null,
      profile,
    });
  }
  if (!roster.length) return invalid('Every selected advisor provider is unavailable.');
  if (bytes(roster.map((seat) => seat.profile)) > 65536)
    return invalid('Advisor profile budget exceeded');
  if (roster.length < prep.selection.desiredCount)
    diagnostics.push('Degraded consultation: fewer seats than requested.');
  diagnostics.push('Upstream identity and per-answer routing are unverified.');
  return { roster, diagnostics, dispatchProfiles };
}
function reserve(record: OrdinaryRecord) {
  for (const seat of record.view.roster)
    record.intents.push({
      id: randomUUID(),
      pass: record.view.pass,
      seatKey: seat.key,
      kind: record.view.pass === 1 ? 'spawn' : 'send',
      phase: 'reserved',
      queueId: null,
    });
}
function prompt(prep: Preparation, view: OrdinaryExecution, seat: OrdinarySeat) {
  const { question, scope, options, ruleOuts, sources, skills } = prep.request;
  const packet =
    view.pass === 1
      ? { question, scope, options, ruleOuts, sources, skills: skills ?? [] }
      : buildChallengePacket(view.pass, view.claims);
  return [
    ANALYSIS_GUARDRAIL,
    'You are an ordinary advisor. Normal permissions apply. Do not contact peers, delegate or invoke mutation tools. Source references are caller attestations.',
    view.pass === 1 ? seat.profile.prompt : '',
    JSON.stringify(packet),
    'Return exactly one JSON object with token and analysis fields. Copy this token: ' + seat.token,
    'The analysis must match: ' + JSON.stringify(view.pass === 1 ? Pass1Schema : FollowupSchema),
  ]
    .filter(Boolean)
    .join('\n\n');
}
export function canonicalPath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return invalid('Prepared repository path is unavailable');
  }
}
function settled(snapshot: OrdinarySnapshot) {
  return (
    snapshot.state !== 'other' &&
    snapshot.runtimeState !== 'other' &&
    snapshot.queuedCount === 0 &&
    snapshot.backgroundAgentCount === 0
  );
}

export class OrdinaryConsultations {
  private closed = false;
  private disposed = false;
  private readonly controller = randomUUID();
  private readonly progresses = new Map<string, Promise<OrdinaryExecution>>();
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly projectConfig: ProjectConfigService,
    private readonly runtime?: OrdinaryConsultationRuntime,
  ) {}
  private live(record: OrdinaryRecord) {
    return record.controller != null && record.leaseUntilMs > this.clock.now().getTime();
  }
  private holds(record: OrdinaryRecord, generation: number) {
    return (
      !this.closed &&
      this.runtime?.hostId === record.target.engineHostId &&
      this.live(record) &&
      record.controller === this.controller &&
      record.generation === generation
    );
  }
  private foreign(record: OrdinaryRecord) {
    return this.live(record) && record.controller !== this.controller;
  }
  private acquire(record: OrdinaryRecord) {
    if (this.runtime?.hostId !== record.target.engineHostId || this.foreign(record)) return false;
    const takeover = !this.live(record);
    if (takeover) {
      record.controller = this.controller;
      record.generation = (record.generation ?? 0) + 1;
    }
    record.leaseUntilMs = this.clock.now().getTime() + leaseDurationMs;
    if (takeover && interrupt(record)) this.save(record);
    else this.store.saveOrdinary(record);
    return true;
  }
  private open() {
    if (this.closed) conflict('Ordinary consultation controller disposed');
  }
  private adapter(target?: OrdinaryTarget) {
    this.open();
    if (!this.runtime) throw new PostboxError('CONSULTATION_UNSUPPORTED', unavailable);
    if (target && target.engineHostId !== this.runtime.hostId)
      throw new PostboxError('FORBIDDEN', 'Ordinary consultation engine host changed');
    return this.runtime;
  }
  private owned(owner: Caller, id: string) {
    this.open();
    const record = this.store.getOrdinary(id);
    if (!record || record.tenantId !== owner.tenantId || record.actorId !== owner.actorId)
      throw new PostboxError('NOT_FOUND', 'ordinary consultation not found');
    return record;
  }
  private save(record: OrdinaryRecord) {
    settle(record.view);
    record.view.revision++;
    checked(OrdinaryExecutionSchema, record.view, 512 * 1024);
    this.store.saveOrdinary(record);
  }
  private expired(record: OrdinaryRecord) {
    return this.clock.now().getTime() >= Date.parse(record.view.deadlineAt);
  }
  revokeAdmission(): void {
    this.closed = true;
  }
  dispose() {
    this.revokeAdmission();
    if (this.disposed) return;
    this.disposed = true;
    this.store.transaction(() => {
      for (const record of this.store.activeOrdinary()) {
        if (record.controller !== this.controller || !this.live(record)) continue;
        record.controller = null;
        record.leaseUntilMs = 0;
        if (interrupt(record)) this.save(record);
        else this.store.saveOrdinary(record);
      }
    });
  }
  private async verify(id: string, target: OrdinaryTarget, repoPath: string, key = id) {
    const runtime = this.adapter(target);
    this.projectConfig.configPath(target.canonicalRepoPath);
    if (canonicalPath(repoPath) !== target.canonicalRepoPath)
      throw new PostboxError('FORBIDDEN', 'Prepared repository path changed');
    try {
      await read(key, (signal) => runtime.verifyTarget(target, signal));
    } catch (error) {
      if (error instanceof PostboxError) throw error;
      throw new PostboxError('FORBIDDEN', 'Ordinary dispatch destination could not be verified');
    }
    if (canonicalPath(repoPath) !== target.canonicalRepoPath)
      throw new PostboxError('FORBIDDEN', 'Prepared repository path changed');
  }
  async start(owner: Caller, prep: ConsultationRecord, input: Static<typeof OrdinaryStartSchema>) {
    this.open();
    const { id, projectId, environmentId } = input;
    const key = input.key ?? 'start:' + id;
    const maxPasses = input.maxPasses ?? 2;
    const hash = fingerprint('start', { id, projectId, environmentId, key, maxPasses });
    const existing = () => {
      const record = this.store.getOrdinary(id);
      if (record && !replay(record, key, hash)) return conflict('consultation already started');
      return record;
    };
    const previous = existing();
    if (previous) return previous.view;
    const runtime = this.adapter();
    if (prep.view.state !== 'prepared') return conflict('preparation is cancelled');
    if (!projectId || !environmentId) return invalid('projectId and environmentId are required');
    const target = {
      projectId,
      environmentId,
      engineHostId: prep.engineHostId ?? runtime.hostId,
      canonicalRepoPath: prep.canonicalRepoPath ?? canonicalPath(prep.view.request.repoPath),
    };
    await this.verify(id, target, prep.view.request.repoPath);
    const named = namedProfiles(prep.view);
    const catalog = await read(id, (signal, deadlineAtMs) =>
      runtime.catalog(target, signal, { includeDefaults: named.length === 0, deadlineAtMs }),
    );
    const { roster, diagnostics, dispatchProfiles } = choose(prep.view, catalog, named);
    await this.verify(id, target, prep.view.request.repoPath);
    this.open(); // A detached handler can return after the owning SQLite handle closes.
    let admitted = false;
    const record = this.store.transaction(() => {
      const prior = existing();
      if (prior) return prior;
      const prepared = this.store.getConsultation(owner.tenantId, owner.actorId, id);
      if (!prepared || prepared.view.state !== 'prepared')
        return conflict('preparation is cancelled');
      const active = this.store.activeOrdinary();
      if (
        active.some((item) => item.tenantId === owner.tenantId && item.actorId === owner.actorId) ||
        active.reduce((sum, item) => sum + item.view.roster.length, roster.length) > 8
      )
        return conflict('ordinary consultation capacity exceeded');
      if (!prepared.engineHostId || !prepared.canonicalRepoPath) {
        prepared.engineHostId = target.engineHostId;
        prepared.canonicalRepoPath = target.canonicalRepoPath;
        this.store.replaceConsultation(prepared, prepared.view.version);
        diagnostics.push(
          'Bound legacy preparation to the configured host and canonical repository on first start.',
        );
      }
      const now = this.clock.now();
      const result: OrdinaryRecord = {
        ...owner,
        controller: this.controller,
        generation: 1,
        leaseUntilMs: now.getTime() + leaseDurationMs,
        target,
        dispatchProfiles,
        intents: [],
        receipts: [{ key, hash }],
        view: {
          id,
          projectId,
          environmentId,
          mode: 'ordinary',
          isolation: 'not-enforced',
          upstreamIdentityVerified: false,
          revision: 0,
          createdAt: now.toISOString(),
          deadlineAt: new Date(now.getTime() + 1800000).toISOString(),
          stopRequested: false,
          pass: 1,
          maxPasses,
          history: [],
          status: 'running',
          roster,
          diagnostics,
        },
      };
      reserve(result);
      this.save(result);
      admitted = true;
      return result;
    });
    if (admitted) await this.fanout(record, prep.view);
    return this.owned(owner, id).view;
  }
  private async fanout(record: OrdinaryRecord, prep: Preparation) {
    const intents = record.intents.filter((intent) => intent.pass === record.view.pass);
    await Promise.all(intents.map((intent) => this.dispatch(record, prep, intent)));
  }
  private changeIntent(
    initial: OrdinaryRecord,
    expected: DispatchIntent,
    phases: DispatchIntent['phase'][],
    change: (record: OrdinaryRecord, seat: OrdinarySeat, intent: DispatchIntent) => void,
  ) {
    if (this.closed) return;
    return this.store.transaction(() => {
      const record = this.store.getOrdinary(initial.view.id);
      if (
        !record ||
        !this.holds(record, initial.generation) ||
        record.view.pass !== expected.pass ||
        terminal(record.view)
      )
        return;
      const intent = phaseOf(record, expected.seatKey);
      if (intent.id !== expected.id || !phases.includes(intent.phase)) return;
      change(record, bySeat(record, intent.seatKey), intent);
      this.save(record);
      return record;
    });
  }
  private async dispatch(record: OrdinaryRecord, prep: Preparation, expected: DispatchIntent) {
    const { id } = record.view;
    const seat = bySeat(record, expected.seatKey);
    const packet = prompt(prep, record.view, seat);
    try {
      await this.verify(id, record.target, prep.request.repoPath, expected.id);
      if (expected.kind === 'send') {
        const runtime = this.adapter(record.target);
        const current = await read(id + '/' + seat.key, (signal) => {
          this.open();
          const latest = this.store.getOrdinary(id);
          if (!latest || !this.holds(latest, record.generation) || latest.view.stopRequested)
            return conflict('Followup reservation is no longer dispatchable');
          return runtime.get(seat.threadId!, signal, { includeSettings: false });
        });
        if (
          current.threadId !== seat.threadId ||
          current.projectId !== record.target.projectId ||
          current.environmentId !== record.target.environmentId
        )
          throw new PostboxError('FORBIDDEN', 'Managed thread destination changed');
      }
    } catch {
      this.changeIntent(record, expected, ['reserved'], (latest, current, intent) => {
        intent.phase = 'not_started';
        current.status = latest.view.stopRequested && current.threadId ? 'running' : 'not_started';
        current.error = 'Dispatch destination could not be verified.';
      });
      return;
    }
    const ready = this.changeIntent(record, expected, ['reserved'], (current, member, intent) => {
      if (this.expired(current)) requestStop(current);
      if (current.view.stopRequested) {
        intent.phase = 'not_started';
        member.status = member.threadId ? 'running' : 'not_started';
        return;
      }
      intent.phase = 'dispatching';
      member.status = 'dispatching';
    });
    if (!ready || phaseOf(ready, seat.key).phase !== 'dispatching') return;
    const latest = this.store.getOrdinary(id);
    if (
      !latest ||
      !this.holds(latest, record.generation) ||
      latest.view.pass !== expected.pass ||
      phaseOf(latest, seat.key).id !== expected.id ||
      phaseOf(latest, seat.key).phase !== 'dispatching'
    )
      return;
    if (latest.view.stopRequested || this.expired(latest)) {
      this.changeIntent(record, expected, ['dispatching'], (current, member, intent) => {
        intent.phase = 'not_started';
        member.status = member.threadId ? 'running' : 'not_started';
        requestStop(current);
      });
      return;
    }
    const runtime = this.adapter(record.target);
    type Ack =
      { threadId: string } | { kind: 'sent' } | { kind: 'queued'; queuedMessageId: string };
    const unknown = () =>
      this.changeIntent(record, expected, ['dispatching'], (_, member, intent) => {
        intent.phase = 'unknown';
        member.status = 'uncertain';
        member.error = 'Dispatch acknowledgement unknown.';
      });
    try {
      const mutation: Promise<Ack> =
        expected.kind === 'spawn'
          ? runtime.spawn({
              target: record.target,
              seatKey: seat.key,
              intentId: expected.id,
              profile: record.dispatchProfiles[record.view.roster.indexOf(seat)]!,
              prompt: packet,
            })
          : runtime.send({
              target: record.target,
              threadId: seat.threadId!,
              intentId: expected.id,
              prompt: packet,
            });
      const acknowledged = mutation.then((ack) => {
        const updated = this.changeIntent(
          record,
          expected,
          ['dispatching', 'unknown'],
          (latest, member, intent) => {
            if ('threadId' in ack) {
              if (
                !ack.threadId.trim() ||
                ack.threadId.length > 200 ||
                !this.store.bindOrdinaryThread(ack.threadId, intent.id)
              ) {
                intent.phase = 'unknown';
                member.status = 'uncertain';
                member.error = 'Spawn result could not be uniquely bound.';
                return;
              }
              member.threadId = ack.threadId;
            } else if (ack.kind === 'queued') intent.queueId = ack.queuedMessageId;
            intent.phase = 'acknowledged';
            member.status = 'running';
            delete member.error;
            if (this.expired(latest)) requestStop(latest);
          },
        );
        if (updated?.view.stopRequested) return this.inspect(updated, seat.key);
      });
      await bounded(acknowledged, 10000);
    } catch {
      unknown();
    }
  }

  private async control(key: string, operation: () => Promise<void>) {
    if (outstandingControls.has(key) || outstandingControls.size >= 8)
      return conflict('ordinary stop operation outstanding');
    outstandingControls.add(key);
    const task = operation().finally(() => outstandingControls.delete(key));
    await bounded(task, 10000);
  }
  private async inspect(record: OrdinaryRecord, seatKey: string) {
    const { view, target } = record;
    const seat = bySeat(record, seatKey);
    const intent = phaseOf(record, seatKey);
    const threadId = seat.threadId;
    if (!threadId || terminal(view) || seat.status === 'stopped') return;
    if (!view.stopRequested && (intent.phase !== 'acknowledged' || seat.status !== 'running'))
      return;
    const runtime = this.adapter(target);
    const key = view.id + '/' + seatKey;
    const current = () => {
      if (this.closed) return false;
      const latest = this.store.getOrdinary(view.id);
      return (
        latest?.view.revision === view.revision &&
        this.holds(latest, record.generation) &&
        phaseOf(latest, seatKey).id === intent.id
      );
    };
    const commit = (change: (latest: OrdinaryRecord, member: OrdinarySeat) => void) => {
      if (this.closed) return;
      this.store.transaction(() => {
        if (!current()) return;
        const latest = this.store.getOrdinary(view.id)!;
        change(latest, bySeat(latest, seatKey));
        this.save(latest);
      });
    };
    const matches = (snap: OrdinarySnapshot) =>
      snap.threadId === threadId &&
      snap.projectId === target.projectId &&
      snap.environmentId === target.environmentId;
    try {
      if (view.stopRequested) {
        await this.control(key, async () => {
          if (!current()) return;
          if (intent.queueId) {
            try {
              await runtime.deleteQueued(threadId, intent.queueId);
            } catch {
              /* A missing queue row may already have run. */
            }
          }
          if (current()) await runtime.stop(threadId);
        });
        if (!current() || !['not_started', 'acknowledged'].includes(intent.phase)) return;
        const snapshot = await read(key, async (signal) =>
          current() ? runtime.get(threadId, signal, { includeSettings: false }) : undefined,
        );
        if (snapshot && matches(snapshot) && settled(snapshot))
          commit((_, member) => {
            member.status = 'stopped';
          });
        return;
      }
      const observation = await read(key, async (signal, deadlineAtMs) => {
        if (!current()) return;
        const first = await runtime.get(threadId, signal, { includeSettings: false });
        if (!current() || signal.aborted || !matches(first) || !settled(first)) return;
        const hostError = first.state === 'error' || first.runtimeState === 'error';
        const output = hostError ? null : await runtime.output(threadId, signal);
        if (!current() || signal.aborted) return;
        const second = await runtime.get(threadId, signal, { includeSettings: true, deadlineAtMs });
        if (
          !matches(second) ||
          !settled(second) ||
          first.providerId !== second.providerId ||
          first.updatedAt !== second.updatedAt
        )
          return;
        return {
          output,
          snapshot: second,
          hostError: hostError || second.state === 'error' || second.runtimeState === 'error',
        };
      });
      if (!observation) return;
      const { output, snapshot, hostError } = observation;
      commit((latest, member) => {
        if (this.expired(latest)) {
          requestStop(latest);
          return;
        }
        try {
          if (hostError || !output || Buffer.byteLength(output, 'utf8') > 16384) throw new Error();
          const envelope: unknown = JSON.parse(output);
          if (
            !envelope ||
            typeof envelope !== 'object' ||
            Object.keys(envelope).length !== 2 ||
            !('token' in envelope) ||
            !('analysis' in envelope) ||
            envelope.token !== member.token
          )
            throw new Error();
          const analysis =
            view.pass === 1
              ? validatePass1(envelope.analysis)
              : validateFollowup(envelope.analysis, view.claims);
          const history = latest.view.history.flatMap((pass) =>
            pass.answers.map((answer) => answer.analysis),
          );
          const retained = [
            ...history,
            ...latest.view.roster.flatMap((other) => (other.analysis ? [other.analysis] : [])),
            analysis,
          ];
          if (retained.reduce((sum, item) => sum + bytes(item), 0) > 128 * 1024) throw new Error();
          member.status = 'answered';
          member.analysis = analysis;
          member.providerId = snapshot.providerId;
          if (snapshot.reportedSettings)
            member.reportedSettings = {
              source: 'sdk.thread-default-settings',
              ...snapshot.reportedSettings,
            };
        } catch {
          member.status = 'failed';
          member.error = hostError
            ? 'Host reported a thread error.'
            : 'Invalid, stale, or oversized ordinary reply.';
        }
      });
    } catch {
      if (this.closed) return;
      const message =
        seat.key +
        (view.stopRequested
          ? ': ordinary stop or settlement observation unavailable.'
          : ': ordinary observation unavailable.');
      if (
        !view.diagnostics.includes(message) &&
        view.diagnostics.length < 32 &&
        bytes([...view.diagnostics, message]) <= 16384
      )
        commit((latest) => diagnostic(latest.view, message));
    }
  }
  private observationView(record: OrdinaryRecord) {
    if (!terminal(record.view) && this.runtime?.hostId !== record.target.engineHostId)
      diagnostic(
        record.view,
        'Ordinary observation unavailable: the original host bridge is unavailable.',
      );
    if (!terminal(record.view) && this.foreign(record))
      diagnostic(
        record.view,
        'Ordinary observation unavailable: another controller holds the active lease.',
      );
    return record.view;
  }
  private async snapshot(owner: Caller, id: string, expectedGeneration?: number) {
    const start = this.store.transaction(() => {
      const record = this.owned(owner, id);
      if (terminal(record.view)) return record;
      if (expectedGeneration === undefined) this.acquire(record);
      if (
        this.holds(record, expectedGeneration ?? record.generation) &&
        (this.expired(record) || record.view.stopRequested) &&
        requestStop(record)
      )
        this.save(record);
      return record;
    });
    const generation = expectedGeneration ?? start.generation;
    if (
      terminal(start.view) ||
      !this.holds(start, generation) ||
      this.runtime?.hostId !== start.target.engineHostId
    )
      return this.observationView(start);
    for (const member of start.view.roster) {
      const latest = this.owned(owner, id);
      if (!this.holds(latest, generation)) break;
      await this.inspect(latest, member.key);
    }
    return this.observationView(this.owned(owner, id));
  }
  progress(owner: Caller, input: unknown) {
    const { id } = checked(OrdinaryProgressSchema, input);
    this.owned(owner, id);
    let progress = this.progresses.get(id);
    if (!progress) {
      progress = this.snapshot(owner, id).finally(() => this.progresses.delete(id));
      this.progresses.set(id, progress);
    }
    return progress;
  }
  private async command(
    owner: Caller,
    op: string,
    input: { id: string; key: string; expectedRevision: number },
    apply: (record: OrdinaryRecord) => void,
  ) {
    const hash = fingerprint(op, input);
    let changed = false;
    let expired = false;
    const record = this.store.transaction(() => {
      const record = this.owned(owner, input.id);
      if (replay(record, input.key, hash)) return record;
      if (terminal(record.view)) return conflict('ordinary execution is terminal');
      const initialRevision = record.view.revision;
      if (op === 'stop') record.view.stopRequested = true;
      const controlling = this.acquire(record);
      if (!controlling && op !== 'stop')
        return conflict(
          'ordinary command requires the matching host bridge and an available controller lease',
        );
      if (op !== 'stop' && this.expired(record) && !record.view.stopRequested) {
        requestStop(record);
        this.save(record);
        expired = true;
        return record;
      }
      if (initialRevision !== input.expectedRevision)
        return conflict('ordinary execution revision changed');
      if (op === 'stop' && record.receipts.some((item) => item.stop))
        return conflict('ordinary stop already requested');
      if (op !== 'stop' && record.receipts.filter((item) => !item.stop).length >= 15)
        return conflict('ordinary command receipts exhausted');
      if (controlling) apply(record);
      record.receipts.push({ key: input.key, hash, stop: op === 'stop' });
      this.save(record);
      changed = true;
      return record;
    });
    if (expired) {
      await this.snapshot(owner, input.id, record.generation);
      return conflict('ordinary consultation deadline elapsed');
    }
    if (changed && op === 'challenge') {
      const prep = this.store.getConsultation(owner.tenantId, owner.actorId, input.id)!;
      await this.fanout(record, prep.view);
    }
    if (changed && op === 'stop') {
      // A concurrent progress snapshot may predate this stop.
      if (!this.holds(record, record.generation)) return this.observationView(record);
      return this.snapshot(owner, input.id, record.generation);
    }
    const latest = this.owned(owner, input.id);
    return op === 'stop' ? this.observationView(latest) : latest.view;
  }
  challenge(owner: Caller, input: unknown) {
    const command = checked(OrdinaryChallengeSchema, input);
    return this.command(owner, 'challenge', command, (record) => {
      const { view } = record;
      this.adapter(record.target);
      if (
        view.stopRequested ||
        view.pass >= view.maxPasses ||
        !view.roster.every((seat) => seat.status === 'answered')
      )
        return conflict('ordinary challenge requires all answers and an available pass');
      buildChallengePacket(view.pass + 1, command.claims);
      view.history.push({
        pass: view.pass,
        claims: view.claims,
        answers: view.roster.map((seat) => ({
          key: seat.key,
          threadId: seat.threadId,
          providerId: seat.providerId,
          model: seat.model,
          reasoningLevel: seat.reasoningLevel,
          reportedSettings: seat.reportedSettings,
          analysis: seat.analysis!,
        })),
      });
      view.pass++;
      view.claims = command.claims;
      for (const member of view.roster) {
        delete member.analysis;
        delete member.reportedSettings;
        member.providerId = null;
        member.status = 'pending';
        member.token = randomUUID();
      }
      reserve(record);
    });
  }
  finish(owner: Caller, input: unknown) {
    const command = checked(OrdinaryFinishSchema, input);
    return this.command(owner, 'finish', command, (record) => {
      if (record.view.status !== 'awaiting_mediator' || record.view.stopRequested)
        return conflict('ordinary work is unsettled');
      if (bytes(command.synthesis) > 16384) return invalid('Synthesis exceeds 16 KiB');
      record.view.synthesis = validateSynthesis(command.synthesis);
      record.view.status = 'completed';
    });
  }
  stop(owner: Caller, input: unknown) {
    const command = checked(OrdinaryStopSchema, input);
    return this.command(owner, 'stop', command, (record) => requestStop(record));
  }
  reconcile(owner: Caller, input: unknown) {
    const command = checked(OrdinaryReconcileSchema, input);
    return this.command(owner, 'reconcile', command, (record) => {
      const seat = bySeat(record, command.seatKey);
      if (!seat || seat.threadId || seat.status !== 'uncertain' || seat.candidate)
        return conflict('candidate assertion requires one uncertain unbound seat');
      seat.candidate = {
        threadId: command.threadId,
        reason: command.reason,
        controlGranted: false,
      };
    });
  }
}
