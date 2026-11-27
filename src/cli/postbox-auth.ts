import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { findExecutable, record } from '../adapters/providers/runtime';
import { poolHttpUrl, readPoolJson } from './pool-network';
import { readLocalJson, writePrivate } from './postbox-files';

const exec = promisify(execFile);
const defaultTokenUrl = 'https://github.com/login/oauth/access_token';
const credential = /^[\w-]{1,4096}$/;

export type GitHubLogin =
  | { kind: 'gh'; accessToken: string }
  | {
      kind: 'device';
      accessToken: string;
      clientId: string;
      tokenUrl: string;
      refreshToken?: string;
      expiresAt?: number;
    };

async function oauth(url: URL, fields: Record<string, string>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json' },
    body: new URLSearchParams(fields),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const data = record(await readPoolJson(response, 16_384));
  if (!data) throw new Error('Invalid GitHub authorization response');
  return data;
}

function deviceToken(data: Record<string, unknown>, clientId: string, tokenUrl: URL): GitHubLogin {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = data;
  if (typeof accessToken !== 'string' || !credential.test(accessToken))
    throw new Error('GitHub did not issue a usable access token');
  return {
    kind: 'device',
    accessToken,
    clientId,
    tokenUrl: tokenUrl.href,
    refreshToken:
      typeof refreshToken === 'string' && credential.test(refreshToken) ? refreshToken : undefined,
    expiresAt:
      typeof expiresIn === 'number' && Number.isFinite(expiresIn)
        ? Date.now() + expiresIn * 1_000
        : undefined,
  };
}

class DeviceDenied extends Error {}

async function deviceLogin(clientId: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const deviceUrl = poolHttpUrl(
    env.POSTBOX_GITHUB_DEVICE_URL ?? 'https://github.com/login/device/code',
  );
  const tokenUrl = poolHttpUrl(env.POSTBOX_GITHUB_TOKEN_URL ?? defaultTokenUrl);
  const device = await oauth(deviceUrl, { client_id: clientId }, signal);
  const {
    device_code: code,
    user_code: userCode,
    verification_uri: verification,
    expires_in: expiresIn,
  } = device;
  if (
    typeof code !== 'string' ||
    !credential.test(code) ||
    typeof userCode !== 'string' ||
    !/^[A-Z0-9-]{1,32}$/i.test(userCode) ||
    typeof verification !== 'string' ||
    typeof expiresIn !== 'number' ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  )
    throw new Error('GitHub device authorization unavailable');
  const uri = poolHttpUrl(verification);
  process.stdout.write(`Open ${uri.href} and enter code ${userCode}.\n`);
  let interval = typeof device.interval === 'number' && device.interval >= 1 ? device.interval : 5;
  const end = Date.now() + Math.min(expiresIn, 1_800) * 1_000;
  while (Date.now() + interval * 1_000 < end) {
    await delay(interval * 1_000, undefined, { signal });
    const result = await oauth(
      tokenUrl,
      {
        client_id: clientId,
        device_code: code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      },
      signal,
    );
    if (result.error === 'authorization_pending') continue;
    if (result.error === 'slow_down') {
      interval = Math.max(interval + 5, typeof result.interval === 'number' ? result.interval : 0);
      continue;
    }
    if (result.error === 'access_denied')
      throw new DeviceDenied('GitHub device authorization denied');
    return deviceToken(result, clientId, tokenUrl);
  }
  throw new Error('GitHub device authorization expired');
}

async function ghToken(): Promise<string> {
  const executable = await findExecutable('gh');
  if (!executable)
    throw new Error('GitHub authentication requires a configured GitHub App or gh auth login');
  try {
    const { stdout } = await exec(executable, ['auth', 'token', '--hostname', 'github.com'], {
      shell: false,
      timeout: 8_000,
      maxBuffer: 8_192,
    });
    if (credential.test(stdout.trim())) return stdout.trim();
  } catch {
    // Some installations expose the configured credential only through the helper.
  }
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['auth', 'git-credential', 'get'], {
      shell: false,
      timeout: 8_000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 8192) child.kill();
    });
    child.stdin.on('error', () => {});
    child.stdin.end('protocol=https\nhost=github.com\n\n');
    child.on('error', () => reject(new Error('gh authentication unavailable')));
    child.on('close', (code) => {
      const token = /^password=(.+)$/m.exec(output)?.[1]?.trim();
      if (code === 0 && token && credential.test(token)) resolve(token);
      else reject(new Error('gh authentication unavailable. Run gh auth login.'));
    });
  });
}

export async function githubLogin(
  clientId: string | null,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<GitHubLogin> {
  if (clientId && /^[\w-]{1,128}$/.test(clientId) && env.POSTBOX_GITHUB_AUTH !== 'gh') {
    try {
      return await deviceLogin(clientId, env, signal);
    } catch (error) {
      if (error instanceof DeviceDenied || signal?.aborted) throw error;
      process.stdout.write('GitHub device authorization unavailable. Trying gh.\n');
    }
  }
  return { kind: 'gh', accessToken: await ghToken() };
}

export function gitToken(path: string): () => Promise<string> {
  let refreshing: Promise<string> | undefined;
  const read = async () => {
    const login = record(await readLocalJson(path));
    if (login?.kind === 'gh') return ghToken();
    if (
      login?.kind !== 'device' ||
      typeof login.accessToken !== 'string' ||
      !credential.test(login.accessToken) ||
      typeof login.clientId !== 'string' ||
      !/^[\w-]{1,128}$/.test(login.clientId) ||
      typeof login.tokenUrl !== 'string'
    )
      throw new Error('GitHub authentication unavailable. Run postbox join.');
    if (typeof login.expiresAt !== 'number' || login.expiresAt > Date.now() + 60_000)
      return login.accessToken;
    if (typeof login.refreshToken !== 'string' || !credential.test(login.refreshToken))
      throw new Error('GitHub authentication expired. Run postbox join.');
    const tokenUrl = poolHttpUrl(login.tokenUrl);
    const result = deviceToken(
      await oauth(tokenUrl, {
        client_id: login.clientId,
        grant_type: 'refresh_token',
        refresh_token: login.refreshToken,
      }),
      login.clientId,
      tokenUrl,
    );
    await writePrivate(path, JSON.stringify(result));
    return result.accessToken;
  };
  return () => {
    refreshing ??= read().finally(() => (refreshing = undefined));
    return refreshing;
  };
}
