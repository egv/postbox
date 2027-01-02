import { describe, expect, it } from 'vitest';
import type { SharedBlocker } from '../../src/domain/shared';
import {
  shouldRetrySharedWorkerFailure,
  type SharedWorkerRetryInput,
} from '../../src/domain/shared-worker-retry';
import { workerFailure } from '../../src/domain/worker-failure';

const actionableNote =
  'index.lock permission denied; missing plugin dependencies; Bearer private-token';
const actionableFailure =
  'Git index write denied; missing or mismatched dependencies; permission denied';

const excludedCauses = [
  ['index.lock', 'Git index write denied'],
  ['listen EPERM', 'sandbox restricted the command'],
  ['cannot find module', 'missing or mismatched dependencies'],
  ['verification', 'isolated verification failed'],
  ['no edits', 'worker produced no edits'],
  ['runner commit', 'runner commit failed'],
  ['rescue restore', 'rescue restore failed'],
  ['EACCES', 'permission denied'],
  [actionableNote, actionableFailure],
] as const;

describe('workerFailure', () => {
  it.each<readonly [note: unknown, expected: string]>([
    ['failing tests in vitest', 'tests failed'],
    ['error TS1234', 'typecheck failed'],
    ['eslint reported errors', 'lint failed'],
    ['command timeout', 'command timed out'],
    ['Provider reported incomplete work', 'Provider reported incomplete work'],
    ['unclassified provider diagnostic', 'Provider reported incomplete work'],
    ['', 'Provider reported incomplete work'],
    [undefined, 'Provider reported incomplete work'],
    [null, 'Provider reported incomplete work'],
    [{ note: 'tests failed' }, 'Provider reported incomplete work'],
    ...excludedCauses,
    [
      'timed out; vitest; eslint; error TS1234; tests failed',
      'typecheck failed; lint failed; tests failed; command timed out',
    ],
    ['no edits; tests failed', 'tests failed; worker produced no edits'],
    ['sandbox; tests failed', 'sandbox restricted the command; tests failed'],
  ])('classifies %j with the exact fixed labels', (note, expected) => {
    expect(workerFailure(note)).toBe(expected);
  });

  it.each(excludedCauses)('preserves the classified string for %s', (_note, expected) => {
    expect(workerFailure(expected)).toBe(expected);
  });
});

const initialFailure: SharedWorkerRetryInput = {
  outcome: 'failed',
  note: 'tests failed',
  attempt: 0,
  reviewIterationCap: 3,
  hasWaitingCandidate: false,
};

describe('shouldRetrySharedWorkerFailure', () => {
  it.each([
    'tests failed',
    'typecheck failed',
    'lint failed',
    'command timed out',
    'Provider reported incomplete work',
    'unclassified provider diagnostic',
    'failing tests in vitest',
    'error TS1234',
    'eslint reported errors',
    'command timeout',
    'tests failed; lint failed',
    'typecheck failed; command timed out',
    'tests failed; typecheck failed; lint failed; command timed out',
    'Provider reported incomplete work; tests failed',
  ])('allows the initial failure when all classified causes are retryable: %s', (note) => {
    expect(shouldRetrySharedWorkerFailure({ ...initialFailure, note })).toBe(true);
  });

  it.each(
    excludedCauses.flatMap(([note, label]) => [
      [note],
      [label],
      [`tests failed; ${note}`],
      [`${note}; command timed out`],
      [`Provider reported incomplete work; ${label}`],
    ]),
  )('rejects excluded causes alone or mixed with retryable causes: %s', (note) => {
    expect(shouldRetrySharedWorkerFailure({ ...initialFailure, note })).toBe(false);
  });

  it.each([
    { attempt: 0, reviewIterationCap: 0, expected: false },
    { attempt: 0, reviewIterationCap: 1, expected: false },
    { attempt: 0, reviewIterationCap: 2, expected: true },
    { attempt: 0, reviewIterationCap: 3, expected: true },
    { attempt: 1, reviewIterationCap: 2, expected: false },
    { attempt: 1, reviewIterationCap: 3, expected: false },
    { attempt: 2, reviewIterationCap: 3, expected: false },
    { attempt: 2, reviewIterationCap: 10, expected: false },
    { attempt: 3, reviewIterationCap: 3, expected: false },
    { attempt: -1, reviewIterationCap: 3, expected: false },
  ])(
    'attempt $attempt with cap $reviewIterationCap has retry eligibility $expected',
    ({ attempt, reviewIterationCap, expected }) => {
      expect(
        shouldRetrySharedWorkerFailure({ ...initialFailure, attempt, reviewIterationCap }),
      ).toBe(expected);
    },
  );

  it.each(['completed', 'deferred_verification'] as const)(
    'does not retry a %s outcome even with retryable failure text',
    (outcome) => {
      expect(shouldRetrySharedWorkerFailure({ ...initialFailure, outcome })).toBe(false);
    },
  );

  it.each<SharedBlocker['classification']>([
    'in_scope_prerequisite',
    'owner_decision',
    'authority_decision',
    'execution_failure',
  ])('does not retry a structured %s blocker', (classification) => {
    expect(
      shouldRetrySharedWorkerFailure({
        ...initialFailure,
        blocker: {
          classification,
          reason: 'tests failed',
          affectedTaskIds: ['task'],
          evidenceDigest: 'evidence',
        },
      }),
    ).toBe(false);
  });

  it.each<{ name: string; exclusions: Partial<SharedWorkerRetryInput> }>([
    {
      name: 'an effective verification policy, even with no required checks',
      exclusions: {
        effectiveVerificationPolicy: {
          policyVersion: '1',
          policyDigest: 'policy',
          rules: [],
          checks: {},
          stageChecks: { work: [], review: [], qa: [] },
        },
      },
    },
    { name: 'C3 waiting-candidate handling', exclusions: { hasWaitingCandidate: true } },
  ])('does not retry with $name', ({ exclusions }) => {
    expect(shouldRetrySharedWorkerFailure({ ...initialFailure, ...exclusions })).toBe(false);
  });
});
