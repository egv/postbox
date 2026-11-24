import { createHash } from 'node:crypto';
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
  CONSULTATION_UNSUPPORTED,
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
/** Preparation only. Intentionally contains no spawner, SDK, waker or crew reference. */
export class ConsultationsService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly projectConfig: ProjectConfigService,
  ) {}
  private owner(caller: Caller): Caller {
    return checked(principalSchema, caller);
  }
  private owned(caller: Caller, id: string): ConsultationRecord {
    const record = this.store.getConsultation(caller.tenantId, caller.actorId, id);
    if (!record) throw new PostboxError('NOT_FOUND', 'consultation preparation not found');
    return record;
  }
  private view(record: ConsultationRecord): Preparation {
    return checked(PreparationSchema, record.view, 256 * 1024);
  }
  prepare(caller: Caller, input: unknown): Preparation {
    const owner = this.owner(caller);
    const request = checked(PrepareConsultationSchema, input);
    const hash = fingerprint(request);
    return this.store.transaction(() => {
      const prior = this.store.findConsultationByKey(owner.tenantId, owner.actorId, request.key);
      if (prior) {
        if (prior.fingerprint !== hash)
          throw new PostboxError('CONFLICT', 'consultation key payload changed');
        return this.view(prior);
      }
      const config = this.projectConfig.read(request.repoPath);
      const selection = selectAdvisors(
        {
          mode: request.mode,
          ...(request.count === undefined ? {} : { count: request.count }),
          ...(request.profiles ? { profiles: request.profiles } : {}),
        },
        config.consultations,
      );
      const packet = makePacket(request);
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
        execution: {
          supported: false,
          code: 'CONSULTATION_UNSUPPORTED',
          reason: CONSULTATION_UNSUPPORTED,
        },
      };
      const record = { ...owner, key: request.key, fingerprint: hash, view };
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
  start(caller: Caller, input: unknown): never {
    const owner = this.owner(caller);
    const request = checked(StartConsultationSchema, input);
    this.owned(owner, request.id);
    throw new PostboxError('CONSULTATION_UNSUPPORTED', CONSULTATION_UNSUPPORTED);
  }
}
