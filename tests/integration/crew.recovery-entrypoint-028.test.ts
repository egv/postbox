import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('starts the actual standalone source and shuts down its maintenance cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'postbox-028-bootstrap-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AUTH_MODE: 'local',
      PORT: '0',
      HOST: '127.0.0.1',
      POSTBOX_DB: join(root, 'synthetic.db'),
      POSTBOX_SPAWNER: 'none',
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  let timer: NodeJS.Timeout | undefined;
  const closed = once(child, 'close');
  const ready = new Promise<boolean>((resolve) => {
    const collect = (data: Buffer) => {
      log = (log + data.toString()).slice(-64_000);
      if (log.includes('postbox HTTP listening')) resolve(true);
      if (log.includes('postbox failed to start')) resolve(false);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    timer = setTimeout(() => resolve(false), 15_000);
  });
  try {
    const started = await ready;
    clearTimeout(timer);
    child.kill('SIGTERM');
    timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const result = await closed;
    expect(started, log).toBe(true);
    expect(result).toEqual([0, null]);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await closed;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 25_000);
