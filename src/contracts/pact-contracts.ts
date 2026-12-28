import type { TSchema } from '@sinclair/typebox';
import { sharedSchemaDefinitions } from './shared-schema';

/** Resolve only the provider contract, without loading shared operation validators. */
function resolve(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(resolve);
  if (!value || typeof value !== 'object') return value;
  const schema = value as Record<string, unknown>;
  if (typeof schema.$ref === 'string') {
    const definition = sharedSchemaDefinitions[schema.$ref.replace('#/$defs/', '')];
    if (!definition) throw new Error('unknown pact contract reference');
    return resolve(definition);
  }
  return Object.fromEntries(Object.entries(schema).map(([key, item]) => [key, resolve(item)]));
}

/** Decision content only: execution identity and pact bindings belong to the runner. */
export const PlannerPactResponseSchema = resolve(
  sharedSchemaDefinitions.PlannerPactResponse,
) as TSchema;

/** Bulletin observation content only; the runner supplies the immutable batch binding. */
export const PlannerBulletinResponseSchema = resolve(
  sharedSchemaDefinitions.PlannerBulletinResponse,
) as TSchema;

export function plannerCoordinationResponseSchema(kind?: 'pact' | 'bulletin'): TSchema {
  return kind === 'bulletin' ? PlannerBulletinResponseSchema : PlannerPactResponseSchema;
}
