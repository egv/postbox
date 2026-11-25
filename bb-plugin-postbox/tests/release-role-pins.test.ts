import { expect, it } from 'vitest';
import { fieldsOf, rowToPatch } from '../lib/project-role-patch';
import type { RoleDef } from '../server';

it('round-trips explicit model values that equal the global, including null, without changing provider/reasoning clears', () => {
  for (const model of ['openai/fixture', null]) {
    const global: RoleDef = { key: 'worker', kind: 'worker', label: 'Worker', description: '', prompt: 'fixture', model, tags: [] };
    const original = { model, provider: '', reasoningLevel: '' };
    expect(rowToPatch({ key: global.key, global, fields: fieldsOf(global), kind: global.kind }, original)).toEqual(original);
  }
});
