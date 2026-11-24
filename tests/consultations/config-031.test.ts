import { expect, it } from 'vitest';
import { validateCrewFileConfig } from '../../src/services/project-config';
import { Value } from '@sinclair/typebox/value';
import {
  ConsultationConfigSchema,
  PreparationSchema,
} from '../../specs/031-advisor-council/schemas';

import { config } from './inputs';
it('preserves consultation profiles/presets separately from execution roles', () => {
  expect(validateCrewFileConfig({ maxParallelWorkers: 2, consultations: config })).toEqual({
    maxParallelWorkers: 2,
    consultations: config,
  });
});
for (const value of [
  { ...config, advisor: 'missing' },
  { ...config, council: ['a', 'a'] },
  { ...config, unexpected: true },
  { advisors: { a: { ...config.advisors.a, family: 'invented' } } },
  { advisors: { ['a'.repeat(201)]: config.advisors.a } },
  { advisors: { a: { ...config.advisors.a, provider: '-bad' } } },
  { advisors: { a: { ...config.advisors.a, model: 'bad+model' } } },
  {
    advisors: Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => ['p' + i, config.advisors.a]),
    ),
  },
])
  it('rejects malformed/referring-to-missing consultation config', () => {
    expect(() => validateCrewFileConfig({ consultations: value })).toThrow();
  });
it('schema catches map key length, opaque model brackets and lifecycle correlation', () => {
  expect(Value.Check(ConsultationConfigSchema, config)).toBe(true);
  expect(
    Value.Check(ConsultationConfigSchema, { advisors: { ['a'.repeat(201)]: config.advisors.a } }),
  ).toBe(false);
  expect(Value.Check(PreparationSchema, { version: 99, state: 'prepared' })).toBe(false);
});
