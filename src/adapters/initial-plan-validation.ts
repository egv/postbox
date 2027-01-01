import Ajv, { type ErrorObject } from 'ajv';
import { sharedSchemaDefinitions } from '../contracts/shared-schema';
import type { SharedPlannerProposal } from '../domain/shared';
import { sharedInitialPlan } from '../domain/taskgraph';

export const MAX_INITIAL_PLAN_FEEDBACK_LENGTH = 512;
export const INITIAL_PLAN_FORMAT_FEEDBACK =
  'Return one JSON object with a tasks array matching the planner schema. Include every required task field and no extra properties.';

// Validate the authored proposal, before normalization or deduplication. Use the
// same schema and Unicode code-point semantics as the coordinator. Stop at the
// first failure rather than collecting diagnostics proportional to provider data.
const validateProposal = new Ajv({
  strict: false,
  validateFormats: false,
}).compile<SharedPlannerProposal>({
  $ref: '#/$defs/PlannerProposal',
  $defs: sharedSchemaDefinitions,
});

const pathFields = new Set([
  ...['PlannerProposal', 'TaskInput', 'PeerRelationDeclaration'].flatMap((name) =>
    Object.keys(
      (sharedSchemaDefinitions[name] as { properties: Record<string, unknown> }).properties,
    ),
  ),
]);

function safePath(path: string): string {
  if (!path) return 'proposal';
  return (
    '/' +
    path
      .split('/')
      .slice(1, 9)
      .map((part) => (pathFields.has(part) || /^\d{1,4}$/.test(part) ? part : '?'))
      .join('/')
      .slice(0, 160)
  );
}

function schemaFeedback(error: ErrorObject | undefined): string {
  if (!error) return INITIAL_PLAN_FORMAT_FEEDBACK;
  const path = safePath(error.instancePath);
  let rule: string;
  // Error messages, values, unknown property names and graph error strings may
  // contain provider text. Only schema-owned paths, limits and fixed guidance
  // may enter a correction prompt.
  switch (error.keyword) {
    case 'type':
      rule = `Use the required ${error.params.type} type.`;
      break;
    case 'maxItems':
      rule = `Use at most ${error.params.limit} items.`;
      break;
    case 'minItems':
      rule = `Use at least ${error.params.limit} items.`;
      break;
    case 'maxLength':
      rule = `Use at most ${error.params.limit} Unicode code points.`;
      break;
    case 'minLength':
      rule = `Use at least ${error.params.limit} Unicode code points.`;
      break;
    case 'uniqueItems':
      rule = 'Remove duplicate items.';
      break;
    case 'additionalProperties':
      rule = 'Remove properties not declared in the planner schema.';
      break;
    case 'required':
      rule = pathFields.has(error.params.missingProperty)
        ? `Include the required ${error.params.missingProperty} field.`
        : 'Include every required field from the planner schema.';
      break;
    case 'pattern':
      rule = /(?:^|\/)territory\/\d+$/.test(path)
        ? "Use a nonempty repository-relative prefix of 1..1024 Unicode code points before normalization. No absolute or drive paths, backslashes, NUL, '..' segments or globs (*, ?, [, ]). './', repeated '/' and trailing '/' are allowed."
        : /(?:^|\/)contracts\/\d+$/.test(path)
          ? 'Use a nonblank contract identifier of 1..256 Unicode code points.'
          : path.endsWith('/description')
            ? 'Use a description of 1..8192 Unicode code points, counting newlines.'
            : 'Use a nonblank string matching the planner schema.';
      break;
    default:
      rule = path.endsWith('/kind')
        ? 'Use sequence, deduplicate, partition or shared_contract.'
        : path.endsWith('/role')
          ? 'Use worker or dev.'
          : path.endsWith('/gitMode')
            ? 'Use wait_only or rebase_onto_peer.'
            : 'Use the field type and allowed values declared in the planner schema.';
  }
  return `${path}: ${rule}`.slice(0, MAX_INITIAL_PLAN_FEEDBACK_LENGTH);
}

/** Local rejection only: never use this to retry a rejected or ambiguous write. */
export function initialPlanFeedback(value: unknown): string | undefined {
  if (!validateProposal(value)) return schemaFeedback(validateProposal.errors?.[0]);
  try {
    sharedInitialPlan(value.tasks);
  } catch {
    return 'tasks: Use unique keys, existing dependency keys and no cycles. Include exactly one terminal integration task depending directly or transitively on every other task. Tasks with existingIssueId must be substantial.';
  }
  return undefined;
}
