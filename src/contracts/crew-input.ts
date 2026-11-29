import Ajv from 'ajv';
import httpCatalog from '../../specs/030-crew-input-supervision/openapi.json';
import { ClassBAutonomyRequiredError, validateClassCEscalation } from '../domain/decisions';
import { PostboxError } from '../domain/errors';
import type { InputOperation } from '../domain/crew-input';
import { ContradictoryVerdictError } from '../domain/review';
import { inputContract, inputOperations } from './crew-input-schemas';

const ajv = new Ajv({ strict: false });
ajv.addFormat('date-time', (value: string) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
});
const validators = new Map(
  inputOperations.map((operation) => [operation, ajv.compile(inputContract(operation).schema)]),
);
const resultValidators = new Map(
  inputOperations.map((operation) => [operation, ajv.compile(inputContract(operation).result)]),
);

const httpReceiptNames = [
  'Ok',
  'ReviewResult',
  'UnboundStartReceipt',
  'SupervisedStartReceipt',
  'StartError',
  'ProtectedStartConflict',
  'StartDispatchUnknownError',
  'OutputError',
  'Error',
] as const;
const httpValidators = new Map(
  httpReceiptNames.map((name) => [
    name,
    ajv.compile({ components: httpCatalog.components, $ref: `#/components/schemas/${name}` }),
  ]),
);

export function validInputHttp(name: (typeof httpReceiptNames)[number], value: unknown): boolean {
  return httpValidators.get(name)?.(value) === true;
}

export function validInputReceipt(operation: InputOperation, value: unknown): boolean {
  return resultValidators.get(operation)?.(value) === true;
}

export function validateInput(operation: InputOperation, body: unknown): void {
  if (operation === 'ask' && body && typeof body === 'object') {
    const { classCRequired, escalationClass, reasonCategory } = body as Record<string, unknown>;
    validateClassCEscalation({ escalationClass, reasonCategory }, classCRequired === true);
  }
  if (!validators.get(operation)?.(body) || Buffer.byteLength(JSON.stringify(body)) > 32_768)
    throw new InputError('INVALID_BODY');
}

export class InputError extends PostboxError {
  constructor(
    code: ConstructorParameters<typeof PostboxError>[0],
    readonly detail?: string,
  ) {
    super(code, safeMessages[code] ?? 'Internal error');
  }
}

const safeMessages: Partial<Record<ConstructorParameters<typeof PostboxError>[0], string>> = {
  INVALID_BODY: 'Invalid request body',
  INVALID_PLAN: 'Invalid plan',
  UNAUTHENTICATED: 'Authentication is required',
  FORBIDDEN: 'Current native authority is required',
  NOT_FOUND: 'Item not found',
  CONFLICT: 'Current state does not permit the operation',
  INTERNAL: 'Internal error',
};

export function inputError(error: unknown, allowInvalidPlan = false) {
  const candidate = error as { code?: string; statusCode?: number };
  const code =
    error instanceof PostboxError && error.code === 'INVALID_PLAN' && !allowInvalidPlan
      ? 'INVALID_BODY'
      : error instanceof PostboxError && safeMessages[error.code]
        ? error.code
        : candidate?.statusCode && candidate.statusCode >= 400 && candidate.statusCode < 500
          ? 'INVALID_BODY'
          : 'INTERNAL';
  return {
    code,
    message:
      error instanceof ContradictoryVerdictError
        ? 'CONTRADICTORY_VERDICT: The verdict conflicts with its findings.'
        : error instanceof ClassBAutonomyRequiredError
          ? error.message
          : safeMessages[code]!,
    ...(error instanceof InputError && error.detail ? { detail: error.detail } : {}),
  };
}

export const isInputId = (id: string) => /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
export const neutralInputActor = 'postbox-input-hint';
