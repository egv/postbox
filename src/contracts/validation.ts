import Ajv, { type ValidateFunction } from 'ajv';
import type { TSchema } from '@sinclair/typebox';

// JSON Schema counts Unicode code points. TypeBox Value.Check counts UTF-16
// units, so it cannot validate these public length contracts faithfully.
// Each root has an isolated registry: derived schemas can share an $id.
const validators = new WeakMap<TSchema, ValidateFunction>();
export function conforms(schema: TSchema, value: unknown): boolean {
  let validate = validators.get(schema);
  if (!validate) {
    validate = new Ajv({
      strict: false,
      coerceTypes: false,
      removeAdditional: false,
      useDefaults: false,
      validateFormats: false,
    }).compile(schema);
    validators.set(schema, validate);
  }
  return validate(value);
}
