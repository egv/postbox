import { afterEach, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile, chmod, access } from 'node:fs/promises';
import { join } from 'node:path';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';
import { tokens, scopeInput } from '../helpers/shared-026';
let h: GitHubHarness | undefined;
let child: ChildProcess | undefined;
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await once(child, 'close');
  }
  child = undefined;
  await h?.close();
  h = undefined;
});
async function file() {
  h = await githubHarness();
  const key = join(h.root, 'replay.key');
  await writeFile(key, Buffer.alloc(32, 7), { mode: 0o600 });
  const value = {
    collaborationId: 'collaboration',
    keyId: 'key',
    replayKeyFile: key,
    credentials: h.shared.credentials,
    acceptedDesigns: h.acceptedDesigns,
    artifactOrigins: [],
    github: h.githubSettings,
  };
  const path = join(h.root, 'server.json');
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  return { path, value };
}
async function start(path: string) {
  const db = join(h!.root, 'entrypoint.db');
  child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      POSTBOX_LISTENER_PROFILE: 'shared',
      SHARED_CONFIG_FILE: path,
      POSTBOX_DB: db,
      PORT: '0',
      LOG_LEVEL: 'info',
      POSTBOX_SPAWNER: 'none',
      TSX_DISABLE_CACHE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const processChild = child;
  let output = '';
  const result = await new Promise<{ address?: string; code?: number | null; output: string }>(
    (resolve) => {
      let settled = false;
      const finish = (v: { address?: string; code?: number | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ...v, output });
      };
      const timer = setTimeout(() => {
        processChild.kill('SIGTERM');
        finish({ code: -1 });
      }, 15_000);
      processChild.stdout!.on('data', (bytes) => {
        output += String(bytes);
        for (const line of output.split('\n')) {
          try {
            const v = JSON.parse(line) as Record<string, unknown>;
            if (typeof v.address === 'string') finish({ address: v.address });
          } catch {
            /* Partial log line. */
          }
        }
      });
      processChild.stderr!.on('data', (bytes) => {
        output += String(bytes);
      });
      processChild.once('close', (code) => finish({ code }));
    },
  );
  return { ...result, db };
}
it('runs the documented shared entrypoint with private file config and actual fake App verifier', async () => {
  const config = await file();
  const result = await start(config.path);
  expect(result.address, result.output).toMatch(/^http:\/\/127\.0\.0\.1:/);
  const response = await fetch(result.address + '/v1/shared/scopes/put', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.operator },
    body: JSON.stringify(scopeInput()),
  });
  expect(response.status).toBe(200);
  expect(h!.calls.some((c) => c.path === '/app/installations/10/access_tokens')).toBe(true);
  const legacy = await fetch(result.address + '/v1/status');
  expect(legacy.status).toBe(404);
  expect(result.output).not.toContain(tokens.operator);
});
it.each(['public', 'unknown', 'public-key', 'unknown-lease'] as const)(
  'rejects invalid private startup configuration (%s) before DB writes',
  async (kind) => {
    const config = await file();
    if (kind === 'public') await chmod(config.path, 0o644);
    else if (kind === 'public-key') await chmod(config.value.github.privateKeyFile, 0o644);
    else if (kind === 'unknown-lease')
      await writeFile(
        config.path,
        JSON.stringify({ ...config.value, leasePolicy: { unknown: true } }),
        { mode: 0o600 },
      );
    else
      await writeFile(config.path, JSON.stringify({ ...config.value, unknown: true }), {
        mode: 0o600,
      });
    const result = await start(config.path);
    expect(result.code).toBe(1);
    expect(result.address).toBeUndefined();
    await expect(access(result.db)).rejects.toThrow();
  },
);
