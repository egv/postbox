import { describe, expect, it } from 'vitest';
import { wouldCreateCrossCrewCycle, type CrossCrewDependency } from '../../src/domain/cross-crew';

const scope = { tenantId: 'tenant', scopeId: 'scope' };

function dependency(
  dependentRunId: string,
  upstreamRunId: string,
  overrides: Partial<CrossCrewDependency> = {},
): CrossCrewDependency {
  return {
    ...scope,
    depId: `${dependentRunId}:${upstreamRunId}`,
    dependentRunId,
    upstreamRunId,
    state: 'waiting',
    gitMode: 'wait_only',
    createdAt: '2026-12-20T12:00:00.000Z',
    updatedAt: '2026-12-20T12:00:00.000Z',
    ...overrides,
  };
}

function hasCycle(
  existing: readonly CrossCrewDependency[],
  proposed: readonly CrossCrewDependency[],
): boolean {
  return wouldCreateCrossCrewCycle({ ...scope, existing, proposed });
}

describe('059 cross-crew run dependency cycles', () => {
  it('accepts an empty graph and edges without persistence metadata', () => {
    expect(hasCycle([], [])).toBe(false);
    expect(
      wouldCreateCrossCrewCycle({
        ...scope,
        existing: [],
        proposed: [{ ...scope, dependentRunId: 'a', upstreamRunId: 'b', state: 'waiting' }],
      }),
    ).toBe(false);
  });

  it('accepts a diamond and disconnected DAG components', () => {
    const existing = [dependency('a', 'b'), dependency('b', 'd'), dependency('x', 'y')];
    const proposed = [dependency('a', 'c'), dependency('c', 'd'), dependency('y', 'z')];
    expect(hasCycle(existing, proposed)).toBe(false);
    expect(hasCycle([...existing].reverse(), [...proposed].reverse())).toBe(false);
  });

  it.each([{}, { dependentTaskId: 'a:one', upstreamTaskId: 'a:two' }])(
    'detects self-dependencies at run level: %j',
    (tasks) => {
      expect(hasCycle([], [dependency('a', 'a', tasks)])).toBe(true);
    },
  );

  it('detects a direct cycle through a persisted dependency', () => {
    expect(hasCycle([dependency('a', 'b')], [dependency('b', 'a')])).toBe(true);
  });

  it.each([
    [dependency('a', 'b'), dependency('b', 'a')],
    [dependency('a', 'b'), dependency('b', 'c'), dependency('c', 'a')],
  ])('checks mutually cyclic proposed edges together: %j', (...proposed) => {
    for (const edge of proposed) expect(hasCycle([], [edge])).toBe(false);
    expect(hasCycle([], proposed)).toBe(true);
    expect(hasCycle([], [...proposed].reverse())).toBe(true);
  });

  it('detects a cycle spanning multiple persisted and proposed edges', () => {
    const existing = [dependency('a', 'b'), dependency('b', 'c')];
    const proposed = [dependency('c', 'd'), dependency('d', 'a')];
    for (const edge of proposed) expect(hasCycle(existing, [edge])).toBe(false);
    expect(hasCycle(existing, proposed)).toBe(true);
    expect(hasCycle([...existing].reverse(), [...proposed].reverse())).toBe(true);
  });

  it('projects task dependencies onto runs regardless of task IDs or git mode', () => {
    const existing = [dependency('a', 'b', { dependentTaskId: 'a:one', upstreamTaskId: 'b:one' })];
    const proposed = [
      dependency('b', 'a', {
        dependentTaskId: 'b:two',
        upstreamTaskId: 'a:two',
        gitMode: 'rebase_onto_peer',
      }),
    ];
    expect(hasCycle(existing, proposed)).toBe(true);
  });

  it('treats duplicate run edges as one edge without masking cycles', () => {
    const edge = dependency('a', 'b');
    const existing = [edge, { ...edge, depId: 'duplicate' }];
    const proposed = [
      edge,
      dependency('a', 'b', { depId: 'task-edge', dependentTaskId: 'a:task' }),
      dependency('b', 'c'),
      dependency('b', 'c'),
    ];
    expect(hasCycle(existing, proposed)).toBe(false);
    expect(hasCycle(existing, [...proposed, dependency('c', 'a')])).toBe(true);
  });

  it.each([
    { tenantId: 'other-tenant' },
    { scopeId: 'other-scope' },
    { tenantId: 'other-tenant', scopeId: 'other-scope' },
  ])('isolates both persisted and proposed edges from %j', (foreign) => {
    const reverse = dependency('b', 'a', foreign);
    const self = dependency('a', 'a', foreign);
    expect(hasCycle([reverse, self], [dependency('a', 'b')])).toBe(false);
    expect(hasCycle([dependency('a', 'b')], [reverse, self])).toBe(false);
    expect(
      hasCycle([dependency('a', 'b'), dependency('b', 'c', foreign)], [dependency('c', 'a')]),
    ).toBe(false);
    expect(hasCycle([reverse, self], [dependency('a', 'b'), dependency('b', 'a')])).toBe(true);
  });

  it.each(['waiting', 'satisfied', 'upstream_failed', 'cancelled'] as const)(
    'excludes only cancelled edges from either input: %s',
    (state) => {
      const reverse = dependency('b', 'a', { state });
      const cyclic = state !== 'cancelled';
      expect(hasCycle([reverse], [dependency('a', 'b')])).toBe(cyclic);
      expect(hasCycle([dependency('a', 'b')], [reverse])).toBe(cyclic);
      expect(hasCycle([], [dependency('a', 'a', { state })])).toBe(cyclic);
    },
  );

  it('does not let a cancelled duplicate remove an active edge', () => {
    const edge = dependency('a', 'b');
    const cancelled = dependency('a', 'b', { state: 'cancelled' });
    expect(hasCycle([edge, cancelled], [dependency('b', 'a')])).toBe(true);
    expect(hasCycle([cancelled, edge], [dependency('b', 'a')])).toBe(true);
    expect(hasCycle([dependency('b', 'a')], [edge, cancelled])).toBe(true);
  });

  it('detects pre-existing cycles even with an empty or unrelated proposed batch', () => {
    const existing = [dependency('a', 'b'), dependency('b', 'a')];
    expect(hasCycle(existing, [])).toBe(true);
    expect(hasCycle(existing, [dependency('x', 'y')])).toBe(true);
    expect(hasCycle([dependency('a', 'a')], [])).toBe(true);
  });

  it('uses the entire supplied ledger without a blackboard or recursion-depth bound', () => {
    const length = 20_000;
    const existing = Array.from({ length }, (_, index) =>
      dependency(`run-${index}`, `run-${index + 1}`),
    );
    expect(hasCycle(existing, [dependency(`run-${length}`, 'new-run')])).toBe(false);
    expect(hasCycle(existing, [dependency(`run-${length}`, 'run-0')])).toBe(true);
  });

  it.each([false, true])('leaves frozen inputs unchanged when cyclic=%s', (cyclic) => {
    const existing = Object.freeze([
      Object.freeze(dependency('a', 'b')),
      Object.freeze(dependency('a', 'b', { state: 'cancelled' })),
    ]);
    const proposed = Object.freeze([Object.freeze(dependency('b', cyclic ? 'a' : 'c'))]);
    const input = Object.freeze({ ...scope, existing, proposed });
    const original = structuredClone(input);
    expect(wouldCreateCrossCrewCycle(input)).toBe(cyclic);
    expect(wouldCreateCrossCrewCycle(input)).toBe(cyclic);
    expect(input).toStrictEqual(original);
  });
});
