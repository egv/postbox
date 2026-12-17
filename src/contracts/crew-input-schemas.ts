import catalog from '../../specs/030-crew-input-supervision/mcp.json';
import type { InputOperation } from '../domain/crew-input';
import { classCReasonCategories } from '../domain/decisions';

export const classCEscalationProperties = {
  classCRequired: {
    type: 'boolean',
    description: 'Require escalationClass C and a valid reasonCategory when true.',
  },
  escalationClass: {
    type: 'string',
    enum: ['A', 'B', 'C'],
    description: 'Only Class C may ask for supervisor input. Include reasonCategory when set.',
  },
  reasonCategory: {
    type: 'string',
    enum: classCReasonCategories,
    description: 'The Class C reason for requiring a supervisor decision.',
  },
  impactedBoundary: {
    type: 'string',
    minLength: 1,
    maxLength: 512,
    pattern: '\\S',
    description: 'The spec, architecture, or authority boundary affected by this decision.',
  },
};

const results = {
  ask: 'InputAskOutputSchema',
  query: 'InputQueryOutputSchema',
  reply: 'InputAskOutputSchema',
  'ack-reply': 'InputAskOutputSchema',
  continue: 'InputAskOutputSchema',
  defer: 'ItemReceipt',
  adopt: 'InputAdoptOutputSchema',
} as const;

const operations = {
  ask: {
    schema: 'InputAskInputSchema',
    description:
      'Park the current phase for a Class C decision from the launching supervisor. Supply escalationClass C and reasonCategory, and end the turn after acceptance. Log tactical Class B choices in decisions.',
  },
  query: {
    schema: 'InputQueryInputSchema',
    description: 'Inspect private questions, replies, and notices for the current native identity.',
  },
  reply: {
    schema: 'InputReplyInputSchema',
    description: 'Reply with guidance or decline within existing authority.',
  },
  'ack-reply': {
    schema: 'InputAckReplyInputSchema',
    description: 'Acknowledge the exact current reply; this does not authorize work.',
  },
  continue: {
    schema: 'InputContinueInputSchema',
    description:
      'Request permission to continue the same phase using the exact reply and acknowledgement.',
  },
  defer: {
    schema: 'InputDeferInputSchema',
    description:
      'Defer reminders, rearm an exhausted duty, or dismiss a diagnostic notice without resolving its underlying condition.',
  },
  adopt: {
    schema: 'InputAdoptInputSchema',
    description: 'Bind a legacy run only when the host supplies an exact current grant.',
  },
} as const;

export const inputOperations = Object.keys(operations) as InputOperation[];
export function inputContract(operation: InputOperation) {
  const { schema, description } = operations[operation];
  const expanded = expand(catalog.$defs[schema]) as {
    type: 'object';
    properties: Record<string, unknown>;
    [key: string]: unknown;
  };
  return {
    description,
    name: `postbox_crew_input_${operation.replaceAll('-', '_')}`,
    result: expand(catalog.$defs[results[operation]]) as object,
    schema:
      operation === 'ask'
        ? { ...expanded, properties: { ...expanded.properties, ...classCEscalationProperties } }
        : expanded,
  };
}

function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand);
  if (!value || typeof value !== 'object') return value;
  const ref = '$ref' in value && value.$ref;
  if (typeof ref === 'string') {
    const key = ref.slice('#/$defs/'.length) as keyof typeof catalog.$defs;
    return expand(catalog.$defs[key]);
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, expand(child)]));
}
