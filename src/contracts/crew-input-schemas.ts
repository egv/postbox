import catalog from '../../specs/030-crew-input-supervision/mcp.json';
import type { InputOperation } from '../domain/crew-input';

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
      'Park the current phase and ask the launching supervisor. End the turn after acceptance.',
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
      'Defer reminders for a pending owner decision or deliberately rearm an exhausted duty.',
  },
  adopt: {
    schema: 'InputAdoptInputSchema',
    description: 'Bind a legacy run only when the host supplies an exact current grant.',
  },
} as const;

export const inputOperations = Object.keys(operations) as InputOperation[];
export function inputContract(operation: InputOperation) {
  const { schema, description } = operations[operation];
  return {
    description,
    name: `postbox_crew_input_${operation.replaceAll('-', '_')}`,
    result: expand(catalog.$defs[results[operation]]) as object,
    schema: expand(catalog.$defs[schema]) as { type: 'object'; [key: string]: unknown },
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
