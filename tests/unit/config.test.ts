import { describe, it, expect } from 'vitest';
import { loadConfig } from '../../src/config/config';

describe('loadConfig — worker caps (009 / FR-006, FR-007)', () => {
  it('defaults the global hard cap to 16 and the per-project max to 4', () => {
    const config = loadConfig({});
    expect(config.maxWorkers).toBe(16);
    expect(config.defaultProjectMaxWorkers).toBe(4);
  });

  it('reads POSTBOX_MAX_WORKERS and POSTBOX_PROJECT_MAX_WORKERS from the env', () => {
    const config = loadConfig({ POSTBOX_MAX_WORKERS: '32', POSTBOX_PROJECT_MAX_WORKERS: '8' });
    expect(config.maxWorkers).toBe(32);
    expect(config.defaultProjectMaxWorkers).toBe(8);
  });

  it('falls back to the defaults for empty or non-numeric env values', () => {
    const config = loadConfig({ POSTBOX_MAX_WORKERS: '', POSTBOX_PROJECT_MAX_WORKERS: 'nope' });
    expect(config.maxWorkers).toBe(16);
    expect(config.defaultProjectMaxWorkers).toBe(4);
  });
});
