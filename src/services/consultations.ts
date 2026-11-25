import { createHash } from 'node:crypto';
import type { OrdinaryConsultationRuntime } from '../domain/ordinary-consultation';
import { terminal } from '../domain/ordinary-consultation';
import { OrdinaryConsultations, canonicalPath, unavailable } from './ordinary-consultations';
import { Type } from '@sinclair/typebox';
import { ulid } from 'ulid';
import {
  PrepareConsultationSchema,
  GetConsultationSchema,
  CancelConsultationSchema,
  StartConsultationSchema,
  PreparationSchema,
  type Preparation,
} from '../../specs/031-advisor-council/schemas';
import {
  checked,
  makePacket,
  selectAdvisors,
  type ConsultationRecord,
} from '../domain/consultation';
import { PostboxError } from '../domain/errors';
import type { Clock } from '../domain/clock';
import type { Caller } from '../domain/types';
import type { Store } from '../store/store';
import type { ProjectConfigService } from './project-config';

const principalSchema = Type.Object(
  {
    tenantId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
    actorId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  },
  { additionalProperties: false },
);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
const fingerprint = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
export class ConsultationsService {
  private readonly ordinary: OrdinaryConsultations;
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly projectConfig: ProjectConfigService,
    private readonly runtime?: OrdinaryConsultationRuntime,
  ) {
    this.ordinary = new OrdinaryConsultations(store, clock, projectConfig, runtime);
  }
  private owner(caller: Caller): Caller {
    return checked(principalSchema, caller);
  }
  private owned(caller: Caller, id: string): ConsultationRecord {
    const record = this.store.getConsultation(caller.tenantId, caller.actorId, id);
    if (!record) throw new PostboxError('NOT_FOUND', 'consultation preparation not found');
    return record;
  }
  private capability(): Preparation['execution'] {
    return this.runtime
      ? {
          supported: true,
          mode: 'ordinary',
          isolation: 'not-enforced',
          reason: 'Ordinary advisors have normal workspace and tool permissions.',
        }
      : { supported: false, code: 'CONSULTATION_UNSUPPORTED', reason: unavailable };
  }
  private view(record: ConsultationRecord): Preparation {
    return checked(PreparationSchema, { ...record.view, execution: this.capability() }, 256 * 1024);
  }
  prepare(caller: Caller, input: unknown): Preparation {
    const owner = this.owner(caller);
    const request = checked(PrepareConsultationSchema, input);
    const hash = fingerprint(request);
    const priorView = () => {
      const prior = this.store.findConsultationByKey(owner.tenantId, owner.actorId, request.key);
      if (prior) {
        if (prior.fingerprint !== hash)
          throw new PostboxError('CONFLICT', 'consultation key payload changed');
        return this.view(prior);
      }
    };
    const replay = priorView();
    if (replay) return replay;
    let canonicalRepoPath: string | undefined;
    if (this.runtime) {
      this.projectConfig.configPath(request.repoPath);
      canonicalRepoPath = canonicalPath(request.repoPath);
    }
    const config = this.projectConfig.read(canonicalRepoPath ?? request.repoPath);
    const selection = selectAdvisors(
      {
        mode: request.mode,
        ...(request.count === undefined ? {} : { count: request.count }),
        ...(request.profiles ? { profiles: request.profiles } : {}),
      },
      config.consultations,
    );
    const packet = makePacket(request);
    return this.store.transaction(() => {
      const replay = priorView();
      if (replay) return replay;
      if (this.store.countPreparedConsultations(owner.tenantId, owner.actorId) >= 16)
        throw new PostboxError(
          'CONFLICT',
          'at most 16 prepared consultations per owner; cancel an unused preparation',
        );
      const view: Preparation = {
        id: ulid(),
        version: 1,
        state: 'prepared',
        createdAt: this.clock.now().toISOString(),
        request,
        packet,
        selection,
        execution: this.capability(),
      };
      const record = {
        ...owner,
        key: request.key,
        fingerprint: hash,
        view,
        ...(this.runtime ? { canonicalRepoPath, engineHostId: this.runtime.hostId } : {}),
      };
      checked(PreparationSchema, view, 256 * 1024);
      this.store.insertConsultation(record);
      return this.view(record);
    });
  }
  get(caller: Caller, input: unknown): Preparation {
    const owner = this.owner(caller);
    const request = checked(GetConsultationSchema, input);
    return this.view(this.owned(owner, request.id));
  }
  cancel(caller: Caller, input: unknown): Preparation {
    const owner = this.owner(caller);
    const request = checked(CancelConsultationSchema, input);
    const hash = fingerprint(request);
    return this.store.transaction(() => {
      const record = this.owned(owner, request.id);
      const execution = this.store.getOrdinary(request.id);
      if (execution && !terminal(execution.view))
        throw new PostboxError('CONFLICT', 'ordinary execution is active');
      if (record.view.state === 'cancelled') {
        if (record.cancelFingerprint === hash) return this.view(record);
        throw new PostboxError(
          'CONFLICT',
          'consultation already cancelled or cancellation payload changed',
        );
      }
      if (record.view.version !== request.expectedVersion)
        throw new PostboxError('CONFLICT', 'consultation version changed');
      record.view = {
        ...record.view,
        version: 2,
        state: 'cancelled',
        cancellation: {
          key: request.key,
          reason: request.reason,
          at: this.clock.now().toISOString(),
        },
      };
      record.cancelFingerprint = hash;
      this.store.replaceConsultation(record, request.expectedVersion);
      return this.view(record);
    });
  }
  start(caller: Caller, input: unknown) {
    const owner = this.owner(caller);
    const request = checked(StartConsultationSchema, input);
    const preparation = this.owned(owner, request.id);
    if (!this.runtime && !this.store.getOrdinary(request.id))
      throw new PostboxError('CONSULTATION_UNSUPPORTED', unavailable);
    return this.ordinary.start(owner, preparation, request);
  }
  progress(caller: Caller, input: unknown) {
    return this.ordinary.progress(this.owner(caller), input);
  }
  challenge(caller: Caller, input: unknown) {
    return this.ordinary.challenge(this.owner(caller), input);
  }
  stop(caller: Caller, input: unknown) {
    return this.ordinary.stop(this.owner(caller), input);
  }
  finish(caller: Caller, input: unknown) {
    return this.ordinary.finish(this.owner(caller), input);
  }
  reconcile(caller: Caller, input: unknown) {
    return this.ordinary.reconcile(this.owner(caller), input);
  }
  revokeAdmission(): void {
    this.ordinary.revokeAdmission();
  }
  dispose() {
    this.ordinary.dispose();
  }
}
