import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { parsePoolInviteInput, poolInviteContract } from '../../src/contracts/runner-pool';
import { compileCheck, conforms } from '../../src/contracts/validation';

const session = { scopeId: 'scope', sessionId: 'session', generation: 1, runId: 'run' };
const target = {
  dependencyId: 'dependency',
  satisfiedSha: 'a'.repeat(40),
  expectedIntegrationSha: 'b'.repeat(40),
};

function check(schema: TSchema, value: unknown, expected: boolean) {
  expect(conforms(schema, value), 'JSON Schema').toBe(expected);
  expect(Value.Check(schema, value), 'TypeBox').toBe(expected);
  expect(compileCheck(schema)(value), 'compiled TypeBox').toBe(expected);
}

describe('dependency Git preparation contract', () => {
  const input = poolInviteContract.gitState.inputSchema;

  it('discovers pending preparation by authenticated repository scope', () => {
    const request = {
      scopeId: session.scopeId,
      sessionId: session.sessionId,
      generation: session.generation,
      action: 'pending_preparations',
    };
    check(input, request, true);
    check(input, { ...request, runId: 'unscoped-run' }, false);
    check(
      poolInviteContract.gitState.outputSchema,
      { run: null, previousReviewedSha: null, previousEvidence: null, preparationRunIds: ['run'] },
      true,
    );
  });

  it.each([
    { action: 'prepare_dependency' },
    { action: 'confirm_dependency', preparedSha: 'c'.repeat(40) },
    { action: 'conflict_dependency', conflictingPaths: ['src/change.ts'] },
  ])('binds $action to an exact dependency and downstream revision', (transition) => {
    const request = { ...session, ...target, ...transition };
    check(input, request, true);
    expect(parsePoolInviteInput(input, request)).toEqual(request);
    for (const key of ['dependencyId', 'satisfiedSha', 'expectedIntegrationSha'] as const) {
      const incomplete: Record<string, unknown> = { ...request };
      delete incomplete[key];
      check(input, incomplete, false);
    }
    for (const key of ['satisfiedSha', 'expectedIntegrationSha'] as const)
      check(input, { ...request, [key]: 'branch-name' }, false);
  });

  it('rejects missing confirmation evidence and mixed transition payloads', () => {
    for (const transition of [
      { action: 'confirm_dependency' },
      { action: 'confirm_dependency', preparedSha: 'c'.repeat(40), conflictingPaths: ['x'] },
      { action: 'prepare_dependency', preparedSha: 'c'.repeat(40) },
      { action: 'conflict_dependency', conflictingPaths: [] },
      { action: 'conflict_dependency', conflictingPaths: ['x', 'x'] },
    ])
      check(input, { ...session, ...target, ...transition }, false);
  });

  it('exposes recovery work and exact preparation scope while preserving legacy results', () => {
    const output = poolInviteContract.gitState.outputSchema;
    const result = { run: null, previousReviewedSha: null, previousEvidence: null };
    check(output, result, true);
    check(
      output,
      {
        ...result,
        preparations: [
          {
            ...target,
            state: 'conflict',
            affectedTaskIds: ['affected', 'descendant'],
            conflictingPaths: ['src/change.ts'],
            recoveryTaskId: 'recovery',
            updatedAt: '2026-12-30T12:00:00.000Z',
          },
        ],
      },
      true,
    );
    check(output, { ...result, preparations: [{ ...target, state: 'required' }] }, false);
  });
});
