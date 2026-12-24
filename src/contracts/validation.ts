import Ajv, { type ValidateFunction } from 'ajv';
import { FormatRegistry, type TSchema } from '@sinclair/typebox';
import {
  TypeCompiler,
  TypeCompilerTypeGuardError,
  TypeCompilerUnknownTypeError,
  type CheckFunction,
} from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';

const compiledChecks = new WeakMap<TSchema, CheckFunction>();

/** Compile each schema once, retaining interpreted checks for unsupported types. */
export function compileCheck(schema: TSchema): CheckFunction {
  const cached = compiledChecks.get(schema);
  if (cached) return cached;
  let check: CheckFunction;
  try {
    const validator = TypeCompiler.Compile(schema);
    check = (value) => validator.Check(value);
  } catch (error) {
    if (
      !(error instanceof TypeCompilerTypeGuardError) &&
      !(error instanceof TypeCompilerUnknownTypeError)
    )
      throw error;
    check = (value) => Value.Check(schema, value);
  }
  compiledChecks.set(schema, check);
  return check;
}

// JSON Schema counts Unicode code points. TypeBox Value.Check counts UTF-16
// units, so it cannot validate these public length contracts faithfully.
// Each root has an isolated registry: derived schemas can share an $id.
const validators = new WeakMap<TSchema, ValidateFunction>();
const formatValidators = new WeakMap<TSchema, ValidateFunction>();
export function conforms(schema: TSchema, value: unknown, validateFormats = false): boolean {
  const cache = validateFormats ? formatValidators : validators;
  let validate = cache.get(schema);
  if (!validate) {
    validate = new Ajv({
      strict: false,
      coerceTypes: false,
      removeAdditional: false,
      useDefaults: false,
      validateFormats,
      ...(validateFormats ? { formats: Object.fromEntries(FormatRegistry.Entries()) } : {}),
    }).compile(schema);
    cache.set(schema, validate);
  }
  return validate(value);
}
