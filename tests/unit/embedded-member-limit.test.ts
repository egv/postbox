import { describe, expect, it } from 'vitest';
import { resolveEmbeddedMemberLimit } from '../../src/embed';

describe('embedded member cap', () => {
  it('uses the inherited cap by default and accepts an explicit higher limit', () => {
    expect(resolveEmbeddedMemberLimit(0, 16)).toBe(16);
    expect(resolveEmbeddedMemberLimit(32, 16)).toBe(32);
  });

  it('rejects invalid configured limits', () => {
    for (const value of [-1, 1.5, 257, Number.NaN]) {
      expect(() => resolveEmbeddedMemberLimit(value, 16)).toThrow();
    }
  });
});

it('applies a cap to an embedded engine and changes it without restarting', async () => {
  const { startEmbeddedEngine } = await import('../../src/embed');
  const engine = await startEmbeddedEngine(':memory:', 2);
  try {
    expect(engine.getGlobalMemberLimit()).toBe(2);
    await engine.setGlobalMemberLimit(32);
    expect(engine.getGlobalMemberLimit()).toBe(32);
    const health = await fetch(`${engine.baseUrl}/v1/crew/runs`, {
      headers: { 'x-postbox-actor': 'test-operator' },
    });
    expect(health.status).toBe(200);
  } finally {
    await engine.dispose();
  }
});
