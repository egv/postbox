import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dirs: string[] = [];
const children = new Set<number>();
afterEach(async () => {
  for (const pid of children) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* owned child has already exited */
    }
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }
  children.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (check()) return;
    } catch {
      /* fixture not ready */
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('owned child did not reach fixture barrier');
}

async function launchDetached(dir: string, mode: 'held' | 'future'): Promise<number> {
  const childCode = `
    const fs = require('node:fs');
    const [dir, mode] = process.argv.slice(1);
    const path = require('node:path');
    const file = path.join(dir, 'cache');
    const fd = mode === 'held' ? fs.openSync(file, 'a') : null;
    fs.writeFileSync(path.join(dir, 'ready'), 'ready');
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(dir, 'go'))) return;
      clearInterval(timer);
      if (fd === null) fs.appendFileSync(file, 'late');
      else { fs.writeSync(fd, 'late'); fs.closeSync(fd); }
      fs.writeFileSync(path.join(dir, 'done'), 'done');
      setInterval(() => {}, 1000);
    }, 10);
    setTimeout(() => process.exit(2), 30000).unref();
  `;
  const wrapperCode = `
    const {spawn} = require('node:child_process');
    const [dir, mode, childCode] = process.argv.slice(1);
    const child = spawn(process.execPath, ['-e', childCode, dir, mode], {detached: true, stdio: 'ignore'});
    child.unref();
    console.log(child.pid);
  `;
  return new Promise((resolve, reject) => {
    const parent = spawn(process.execPath, ['-e', wrapperCode, dir, mode, childCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    parent.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    parent.on('error', reject);
    parent.on('close', (code) => {
      const pid = Number(output.trim());
      if (code !== 0 || !Number.isSafeInteger(pid) || pid <= 0)
        return reject(new Error('owned parent failed'));
      children.add(pid);
      resolve(pid);
    });
  });
}

describe('025 host writer fence gap', () => {
  it.each(['held', 'future'] as const)(
    'parent exit and an early observation do not fence a %s writer',
    async (mode) => {
      const dir = mkdtempSync(join(realpathSync(tmpdir()), 'postbox-gap025-'));
      dirs.push(dir);
      const file = join(dir, 'cache');
      writeFileSync(file, 'original');
      await launchDetached(dir, mode);
      await waitFor(() => readFileSync(join(dir, 'ready'), 'utf8') === 'ready');
      // The wrapper exited and the file still has its initial contents. A later writer exists.
      expect(readFileSync(file, 'utf8')).toBe('original');
      writeFileSync(join(dir, 'go'), 'go');
      await waitFor(() => readFileSync(join(dir, 'done'), 'utf8') === 'done');
      expect(readFileSync(file, 'utf8')).toBe('originallate');
    },
  );
});
