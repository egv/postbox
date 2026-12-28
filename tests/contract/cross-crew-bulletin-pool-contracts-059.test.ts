import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  parsePoolInviteInput,
  poolInviteContract,
  type PoolQuotaReleaseInput,
} from '../../src/contracts/runner-pool';
import { compileCheck, conforms } from '../../src/contracts/validation';

const now = '2026-12-28T12:00:00.000Z';
const authority = {
  contractVersion: '1.0',
  correlationId: 'correlation',
  scopeId: 'scope',
  runId: 'run',
  sessionId: 'session',
  generation: 1,
  assignmentId: 'assignment',
  processInstanceId: 'process',
  token: 't'.repeat(43),
};
const batch = { batchId: 'batch', bulletinIds: ['bulletin-a', 'bulletin-b'] } as const;
const bulletin = { coordinationKind: 'bulletin', bulletinBatch: batch } satisfies Pick<
  Extract<PoolQuotaReleaseInput, { coordinationKind: 'bulletin' }>,
  'coordinationKind' | 'bulletinBatch'
>;
const pact = { pactId: 'pact', pactRound: 1 };
const quota = { provider: 'codex', resetsAt: now };
const released = {
  assignmentId: 'assignment',
  retryCost: 0,
  quota: {
    ...quota,
    state: 'paused_limit',
    utilizationPct: null,
    reason: 'Quota exhausted',
    updatedAt: now,
  },
};

function expectSchema(schema: TSchema, value: unknown, expected: boolean) {
  expect(conforms(schema, value), 'JSON Schema').toBe(expected);
  expect(Value.Check(schema, value), 'TypeBox').toBe(expected);
  expect(compileCheck(schema)(value), 'compiled TypeBox').toBe(expected);
}

describe.each(['runCharter', 'quotaRelease'] as const)('059 bulletin %s identity', (operation) => {
  const schema = poolInviteContract[operation].inputSchema;
  const base = { ...authority, ...(operation === 'quotaRelease' ? quota : {}) };

  it('accepts a bulletin batch without changing its claimed membership', () => {
    const request = { ...base, ...bulletin };
    const original = structuredClone(request);
    expectSchema(schema, request, true);
    expect(parsePoolInviteInput(schema, request)).toEqual(original);
    expect(request).toEqual(original);
  });

  it('preserves implicit pact requests and accepts their explicit discriminator', () => {
    for (const binding of [pact, { ...pact, coordinationKind: 'pact' }]) {
      const request = { ...base, ...binding };
      expectSchema(schema, request, true);
      expect(parsePoolInviteInput(schema, request)).toEqual(request);
    }
  });

  it('preserves task and planning targets', () => {
    for (const binding of [{ taskId: 'task', attempt: 0 }, { planningAttempt: 0 }])
      expectSchema(schema, { ...base, ...binding }, true);
  });

  it('rejects mixed, incomplete, and unknown coordination identities', () => {
    const invalid = [
      {},
      { coordinationKind: 'bulletin' },
      { bulletinBatch: batch },
      { coordinationKind: 'pact' },
      { ...bulletin, ...pact },
      { ...bulletin, pactId: 'pact' },
      { ...bulletin, pactRound: 1 },
      { ...bulletin, taskId: 'task' },
      { ...bulletin, attempt: 0 },
      { ...bulletin, planningAttempt: 0 },
      { ...pact, bulletinBatch: batch },
      { ...pact, coordinationKind: 'bulletin' },
      { ...pact, coordinationKind: 'other' },
      { pactId: 'pact' },
      { pactRound: 1 },
      { ...pact, pactRound: 0 },
      { ...pact, pactRound: 3 },
      { ...pact, taskId: 'task', attempt: 0 },
      { ...pact, planningAttempt: 0 },
    ];
    for (const binding of invalid) {
      const request = { ...base, ...binding };
      expectSchema(schema, request, false);
      expect(() => parsePoolInviteInput(schema, request)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    }
  });

  it('rejects malformed or oversized claimed batches', () => {
    for (const bulletinBatch of [
      null,
      {},
      { batchId: 'batch' },
      { bulletinIds: ['bulletin'] },
      { ...batch, batchId: '' },
      { ...batch, bulletinIds: [] },
      { ...batch, bulletinIds: [''] },
      { ...batch, bulletinIds: [4] },
      { ...batch, bulletinIds: ['duplicate', 'duplicate'] },
      { ...batch, bulletinIds: Array.from({ length: 33 }, (_, index) => `bulletin-${index}`) },
      { ...batch, unexpected: true },
    ])
      expectSchema(schema, { ...base, ...bulletin, bulletinBatch }, false);
    expectSchema(
      schema,
      {
        ...base,
        ...bulletin,
        bulletinBatch: {
          ...batch,
          bulletinIds: Array.from({ length: 32 }, (_, index) => `bulletin-${index}`),
        },
      },
      true,
    );
  });
});

describe('059 bulletin quota receipt identity', () => {
  const schema = poolInviteContract.quotaRelease.outputSchema;

  it('accepts bulletin and legacy pact receipts without accepting mixed identities', () => {
    for (const binding of [bulletin, pact, { ...pact, coordinationKind: 'pact' }])
      expectSchema(schema, { ...released, ...binding }, true);
    for (const binding of [
      { ...bulletin, ...pact },
      { ...bulletin, taskId: 'task', attempt: 0, taskState: 'ready' },
      { ...bulletin, planningAttempt: 0, planningState: 'queued' },
      { ...pact, bulletinBatch: batch },
      { bulletinBatch: batch },
      { ...bulletin, bulletinBatch: { ...batch, bulletinIds: [] } },
    ])
      expectSchema(schema, { ...released, ...binding }, false);
  });
});
