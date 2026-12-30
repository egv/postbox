import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  parseSharedInput,
  sharedDefinition,
  sharedSchemaDefinitions,
} from '../../src/contracts/shared';
import { compileCheck, conforms } from '../../src/contracts/validation';
import { normalizeTerritory } from '../../src/domain/territory';

const task = {
  key: 'implement',
  title: 'Implement the change',
  description: 'Update the source and regression tests.',
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
};
const relation = { kind: 'partition', targetRunId: 'peer' };
const identity = {
  contractVersion: '1.0',
  correlationId: 'correlation',
  requestId: 'request',
  runId: 'run',
  expectedRevision: 0,
  designManifestDigest: 'a'.repeat(64),
  designReviewReceiptId: 'receipt',
  expectedDesignRegistryRevision: 0,
  sessionId: 'session',
  generation: 0,
  assignmentId: 'assignment',
  token: 't'.repeat(43),
  planningAttempt: 0,
  processInstanceId: 'process',
};
const schemas = new Map(
  ['PlannerProposal', 'TaskInput', 'PeerRelationDeclaration', 'PlanInput', 'ChangeAmendInput'].map(
    (name) => [
      name,
      {
        resolved: sharedDefinition(name),
        raw: Type.Unsafe({ $ref: `#/$defs/${name}`, $defs: sharedSchemaDefinitions }),
      },
    ],
  ),
);

function expectSchema(name: string, value: unknown, valid: boolean) {
  const { resolved, raw } = schemas.get(name)!;
  expect(Value.Check(resolved, value), `${name} local Value.Check`).toBe(valid);
  expect(compileCheck(resolved)(value), `${name} compiled TypeBox`).toBe(valid);
  expect(conforms(resolved, value), `${name} resolved JSON Schema`).toBe(valid);
  expect(conforms(raw, value), `${name} catalog JSON Schema`).toBe(valid);
}

interface Proposal {
  tasks: Record<string, unknown>[];
  [key: string]: unknown;
}

function coordinatorInput(operation: 'plan' | 'change_amend', proposal: Proposal) {
  const { tasks, ...declarations } = proposal;
  return {
    ...identity,
    ...declarations,
    ...(operation === 'plan'
      ? { tasks }
      : { newTasks: tasks, changeRequestId: 'change', addDependencies: [] }),
  };
}

function expectCoordinator(proposal: Proposal, valid: boolean) {
  for (const operation of ['plan', 'change_amend'] as const) {
    const input = coordinatorInput(operation, proposal);
    expectSchema(operation === 'plan' ? 'PlanInput' : 'ChangeAmendInput', input, valid);
    if (valid) expect(() => parseSharedInput(operation, input)).not.toThrow();
    else
      expect(() => parseSharedInput(operation, input)).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
  }
}

function expectProposalParity(proposal: Proposal, valid: boolean) {
  const original = structuredClone(proposal);
  expectSchema('PlannerProposal', proposal, valid);
  expectCoordinator(proposal, valid);
  expect(proposal).toStrictEqual(original);
}

const levels = ['proposal', 'task', 'proposal relation', 'task relation'] as const;
function withDeclarations(level: (typeof levels)[number], fields: Record<string, unknown>) {
  switch (level) {
    case 'proposal':
      return { tasks: [task], ...fields };
    case 'task':
      return { tasks: [{ ...task, ...fields }] };
    case 'proposal relation':
      return { tasks: [task], peerRelations: [{ ...relation, ...fields }] };
    case 'task relation':
      return { tasks: [{ ...task, peerRelations: [{ ...relation, ...fields }] }] };
  }
}

describe.each(levels)('planner %s declaration parity', (level) => {
  it.each([
    '',
    '.',
    './',
    '././',
    '///',
    '/src',
    '//server/share',
    'C:/src',
    'c:src',
    '\\\\server\\share',
    'src\\file',
    '..',
    '../src',
    'src/..',
    'src/../file',
    'src//../file',
    'src/**',
    'src/*',
    'src/?',
    'src/[abc]',
    'src/file]',
    'src/\0file',
  ])('rejects invalid territory prefix %j locally and at the coordinator', (prefix) => {
    expect(() => normalizeTerritory([prefix])).toThrow();
    expectProposalParity(withDeclarations(level, { territory: [prefix] }), false);
  });

  it.each([
    'src',
    './src//feature/',
    'src/./Feature/file.ts',
    'src/.../file',
    'src/.hidden',
    'src/..hidden',
    'src/line\nbreak',
    ' ',
  ])('retains the relative prefix %j accepted by normalization', (prefix) => {
    const normalized = normalizeTerritory([prefix]);
    const proposal = withDeclarations(level, { territory: [prefix] });
    expectProposalParity(proposal, true);
    const expected = withDeclarations(level, { territory: normalized });
    for (const operation of ['plan', 'change_amend'] as const) {
      expect(parseSharedInput(operation, coordinatorInput(operation, proposal))).toStrictEqual(
        coordinatorInput(operation, expected),
      );
    }
  });

  it('normalizes and deduplicates canonicalizable prefixes without mutating declarations', () => {
    const proposal = withDeclarations(level, {
      territory: ['./src//feature/', 'src/feature', 'src/./Feature/file.ts'],
    });
    const original = structuredClone(proposal);
    const expected = withDeclarations(level, {
      territory: ['src/feature', 'src/Feature/file.ts'],
    });
    expectProposalParity(proposal, true);
    for (const operation of ['plan', 'change_amend'] as const) {
      expect(parseSharedInput(operation, coordinatorInput(operation, proposal))).toStrictEqual(
        coordinatorInput(operation, expected),
      );
    }
    expect(proposal).toStrictEqual(original);
  });

  it('bounds PlannerProposal territory at 32 entries while preserving coordinator wire capacity', () => {
    for (const count of [0, 1, 32, 33]) {
      const entries = Array.from({ length: count }, (_, index) => `entry-${index}`);
      const proposal = withDeclarations(level, { territory: entries });
      expectSchema('PlannerProposal', proposal, count <= 32);
      expectCoordinator(proposal, true);
    }
    expectSchema(
      'PlannerProposal',
      withDeclarations(level, { territory: Array(33).fill('same') }),
      false,
    );
  });

  it('bounds contracts declarations at 32 entries locally and at the coordinator', () => {
    for (const count of [0, 1, 32, 33]) {
      const entries = Array.from({ length: count }, (_, index) => `entry-${index}`);
      expectProposalParity(withDeclarations(level, { contracts: entries }), count <= 32);
    }
    expectProposalParity(withDeclarations(level, { contracts: Array(33).fill('same') }), false);
  });

  it.each(['a', '😀', '\ud800', '\udc00'])(
    'counts PlannerProposal territory code points for %j',
    (unit) => {
      for (const count of [1, 1024, 1025]) {
        expectSchema(
          'PlannerProposal',
          withDeclarations(level, { territory: [unit.repeat(count)] }),
          count <= 1024,
        );
      }
      expectSchema(
        'PlannerProposal',
        withDeclarations(level, { territory: [`./${unit.repeat(1024)}`] }),
        false,
      );
    },
  );

  it.each(['a', '😀', '\ud800', '\udc00'])(
    'retains stricter contract code point limits for %j',
    (unit) => {
      for (const count of [0, 1, 256, 257]) {
        expectProposalParity(
          withDeclarations(level, { contracts: [unit.repeat(count)] }),
          count > 0 && count <= 256,
        );
      }
    },
  );

  it('retains nonblank contracts and their literal text', () => {
    expectProposalParity(withDeclarations(level, { contracts: [' \n\t'] }), false);
    const proposal = withDeclarations(level, {
      contracts: [' POST /v1//invoices ', 'Billing.record', 'Billing.record'],
    });
    expectProposalParity(proposal, true);
    for (const operation of ['plan', 'change_amend'] as const) {
      const input = coordinatorInput(operation, proposal);
      expect(parseSharedInput(operation, input)).toStrictEqual(input);
    }
  });
});

describe('planner proposal and task boundaries', () => {
  it.each([1, 20, 21, 100, 101])(
    'bounds PlannerProposal at 20 tasks and coordinator wire inputs at 100 tasks: %i tasks',
    (count) => {
      const tasks = Array.from({ length: count }, (_, index) => ({
        ...task,
        key: `task-${index}`,
      }));
      expectSchema('PlannerProposal', { tasks }, count <= 20);
      expectCoordinator({ tasks }, count <= 100);
    },
  );

  it('preserves task uniqueness and the existing empty amendment allowance', () => {
    expectProposalParity({ tasks: [task, task] }, false);
    expectSchema('PlannerProposal', { tasks: [] }, false);
    const plan = coordinatorInput('plan', { tasks: [] });
    expectSchema('PlanInput', plan, false);
    expect(() => parseSharedInput('plan', plan)).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
    const amendment = coordinatorInput('change_amend', { tasks: [] });
    expectSchema('ChangeAmendInput', amendment, true);
    expect(parseSharedInput('change_amend', amendment)).toStrictEqual(amendment);
  });

  it.each(['a', '😀', '\ud800', '\udc00'])(
    'bounds PlannerProposal task description code points at 8192 for %j matching coordinator wire descriptions',
    (unit) => {
      for (const count of [0, 1, 8192, 8193]) {
        const value = { ...task, description: unit.repeat(count) };
        expectSchema('PlannerProposal', { tasks: [value] }, count > 0 && count <= 8192);
      }
      expectCoordinator({ tasks: [{ ...task, description: '🧾'.repeat(4096) }] }, true);
    },
  );

  it('preserves whitespace and multi-kilobyte descriptions and counts embedded newlines on PlannerProposal', () => {
    expectProposalParity({ tasks: [{ ...task, description: 'a'.repeat(4398) }] }, true);
    expectProposalParity({ tasks: [{ ...task, description: 'a'.repeat(8192) }] }, true);
    expectProposalParity({ tasks: [{ ...task, description: 'a'.repeat(8193) }] }, false);
    expectSchema('PlannerProposal', { tasks: [{ ...task, description: ' \n\t' }] }, true);
    expectSchema(
      'PlannerProposal',
      { tasks: [{ ...task, description: `${'😀'.repeat(8191)}\n` }] },
      true,
    );
    expectSchema(
      'PlannerProposal',
      { tasks: [{ ...task, description: `${'😀'.repeat(8192)}\n` }] },
      false,
    );
  });

  it('applies prefix rules to standalone TaskInput and PeerRelationDeclaration schemas', () => {
    for (const [name, base] of [
      ['TaskInput', task],
      ['PeerRelationDeclaration', relation],
    ] as const) {
      expectSchema(name, { ...base, territory: ['./src//feature/'] }, true);
      expectSchema(name, { ...base, territory: ['src/**'] }, false);
      expectSchema(name, { ...base, contracts: ['😀'.repeat(256)] }, true);
      expectSchema(name, { ...base, contracts: ['😀'.repeat(257)] }, false);
    }
  });
});

describe('unrelated territory schemas', () => {
  it.each(['RunView', 'TaskView'])('preserves %s territory and relation read shapes', (name) => {
    const schema = sharedDefinition(name);
    const territory = ['src/**', '../escape', '', '😀'.repeat(1025), ...Array(33).fill('src')];
    for (const [field, value] of [
      ['territory', territory],
      ['peerRelations', [{ ...relation, territory }]],
    ] as const) {
      const fieldSchema = schema.properties[field];
      expect(Value.Check(fieldSchema, value), `${name}.${field} local Value.Check`).toBe(true);
      expect(compileCheck(fieldSchema)(value), `${name}.${field} compiled TypeBox`).toBe(true);
      expect(conforms(fieldSchema, value), `${name}.${field} JSON Schema`).toBe(true);
    }
  });

  it('preserves pact territory lexical rules without adding planner size limits', () => {
    const schema = sharedDefinition('CrossCrewPactTaskScope').properties.territory;
    const territory = ['./src//feature/', '😀'.repeat(1025), ...Array(33).fill('src')];
    for (const [value, valid] of [
      [territory, true],
      [['src/**'], false],
      [['../escape'], false],
    ] as const) {
      expect(Value.Check(schema, value), 'pact territory local Value.Check').toBe(valid);
      expect(compileCheck(schema)(value), 'pact territory compiled TypeBox').toBe(valid);
      expect(conforms(schema, value), 'pact territory JSON Schema').toBe(valid);
    }
  });
});
