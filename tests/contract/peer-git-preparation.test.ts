import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { parsePoolInviteInput, poolInviteContract } from '../../src/contracts/runner-pool';
import { compileCheck, conforms } from '../../src/contracts/validation';

const session = { scopeId: 'scope', sessionId: 'session', generation: 1, runId: 'downstream' };
const identity = {
  ...session,
  depId: 'dependency',
  satisfiedSha: 'a'.repeat(40),
  expectedIntegrationSha: 'b'.repeat(40),
};
const schema = poolInviteContract.gitState.inputSchema;

function expectSchema(target: TSchema, value: unknown, expected: boolean) {
  expect(conforms(target, value), 'JSON Schema').toBe(expected);
  expect(Value.Check(target, value), 'TypeBox').toBe(expected);
  expect(compileCheck(target)(value), 'compiled TypeBox').toBe(expected);
}

describe('peer Git preparation contract', () => {
  it('accepts run-wide and task-scoped requirement discovery', () => {
    for (const target of [{}, { taskId: 'task' }]) {
      const request = { ...session, action: 'get', ...target };
      expectSchema(schema, request, true);
      expect(parsePoolInviteInput(schema, request)).toEqual(request);
    }
  });

  it.each([
    { action: 'prepare_peer' },
    { action: 'confirm_peer', integratedSha: 'c'.repeat(40) },
    { action: 'conflict_peer', conflictingPaths: ['src/change.ts'] },
  ])('binds $action to the dependency and both exact revisions', (transition) => {
    const request = { ...identity, ...transition };
    expectSchema(schema, request, true);
    expect(parsePoolInviteInput(schema, request)).toEqual(request);
    for (const field of Object.keys(identity)) {
      const incomplete: Record<string, unknown> = { ...request };
      delete incomplete[field];
      expectSchema(schema, incomplete, false);
    }
    for (const invalid of [
      { ...request, satisfiedSha: 'main' },
      { ...request, expectedIntegrationSha: 'main' },
      { ...request, upstreamRunId: 'untrusted' },
      { ...request, taskId: 'task' },
    ])
      expectSchema(schema, invalid, false);
  });

  it('rejects missing and malformed confirmation or conflict evidence', () => {
    for (const transition of [
      { action: 'confirm_peer' },
      { action: 'confirm_peer', integratedSha: 'HEAD' },
      { action: 'conflict_peer' },
      { action: 'conflict_peer', conflictingPaths: [] },
      { action: 'conflict_peer', conflictingPaths: ['file', 'file'] },
      { action: 'prepare_peer', integratedSha: 'c'.repeat(40) },
    ])
      expectSchema(schema, { ...identity, ...transition }, false);
  });

  it('requires complete assignment and reviewed history authority for rework conflicts', () => {
    const rework = {
      assignmentId: 'assignment',
      processInstanceId: 'process',
      token: 't'.repeat(43),
      taskId: 'dependent',
      attempt: 1,
      previousAttempt: 0,
      previousReviewedSha: 'c'.repeat(40),
      integrationSha: 'd'.repeat(40),
    };
    const request = { ...identity, action: 'conflict_peer', conflictingPaths: ['file'], rework };
    expectSchema(schema, request, true);
    for (const field of Object.keys(rework)) {
      const incomplete: Record<string, unknown> = { ...rework };
      delete incomplete[field];
      expectSchema(schema, { ...request, rework: incomplete }, false);
    }
    for (const invalid of [
      { attempt: 0 },
      { previousAttempt: -1 },
      { previousReviewedSha: 'HEAD' },
      { integrationSha: 'main' },
      { scopeId: 'foreign' },
    ])
      expectSchema(schema, { ...request, rework: { ...rework, ...invalid } }, false);
  });

  it('returns scoped preparation requirements alongside the integration tip', () => {
    const output = {
      run: {
        baseBranch: 'main',
        baseSha: 'd'.repeat(40),
        integrationBranch: 'postbox/run-downstream',
        integrationSha: identity.expectedIntegrationSha,
      },
      previousReviewedSha: null,
      previousEvidence: null,
      preparationRequirements: [
        {
          depId: identity.depId,
          upstreamRunId: 'peer',
          dependentTaskId: 'task',
          satisfiedSha: identity.satisfiedSha,
          expectedIntegrationSha: identity.expectedIntegrationSha,
          state: 'prepared',
        },
      ],
    };
    expectSchema(poolInviteContract.gitState.outputSchema, output, true);
    expectSchema(
      poolInviteContract.gitState.outputSchema,
      {
        ...output,
        preparationRequirements: [{ ...output.preparationRequirements[0], state: 'satisfied' }],
      },
      false,
    );
  });
});
