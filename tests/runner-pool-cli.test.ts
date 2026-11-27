import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { createPoolBridge } from '../src/cli/pool-mcp';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { PoolInvitesService } from '../src/services/pool-invites';
import { buildServices } from '../src/services/container';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { poolInviteContract } from '../src/contracts/runner-pool';
import { findExecutable } from '../src/adapters/providers/runtime';
import { coordinationHarness, type Assignment } from './helpers/shared-026.coordination';
import { hash, tenant, tokens } from './helpers/shared-026';

const exec = promisify(execFile);
const cli = resolve('src/cli/postbox.ts');
const standalone = process.env.POSTBOX_TEST_CLIENT_BINARY;

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

it.each(['unpinned', 'valid', 'mismatched', 'missing snapshot'] as const)(
  'enrolls with the shipped skills and checks the run charter (%s)',
  async (pinState) => {
    const fixture = await coordinationHarness('sqlite');
    const database = new Database(fixture.dbPath);
    const store = new SqliteStore(fixture.dbPath, () => database);
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const localHome = join(fixture.root, 'home');
    const postboxHome = join(localHome, 'postbox');
    const tools = join(fixture.root, 'bin');
    const repository = join(fixture.root, 'repository');
    const remote = join(fixture.root, 'bare.git');
    const promptFile = join(fixture.root, 'provider-prompt');
    const charterMarkdown =
      '# Pinned contributor rules\n\nRun the project verification before finishing.\n';
    const operator = join(fixture.root, 'operator');
    const task = fixture.publishFixtureWork('runner-cli', []);
    const seen: string[] = [];
    const app = buildApp(buildServices(fixture.services.config, store, fixture.clock));
    const oauth = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      seen.push(`${request.url}:${body.get('client_id')}`);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          request.url === '/device'
            ? {
                device_code: 'device',
                user_code: 'ABCD-1234',
                verification_uri: 'https://github.com/login/device',
                expires_in: 20,
                interval: 1,
              }
            : { access_token: 'verified-oauth', refresh_token: 'refresh', expires_in: 28800 },
        ),
      );
    }).listen(0, '127.0.0.1');
    await once(oauth, 'listening');
    const oauthOrigin = `http://127.0.0.1:${(oauth.address() as AddressInfo).port}`;
    let daemon: ReturnType<typeof spawn> | undefined;
    let daemonExit: Promise<unknown[]> | undefined;
    try {
      await Promise.all([
        mkdir(localHome),
        mkdir(tools),
        mkdir(repository),
        writeFile(operator, tokens.operator, { mode: 0o600 }),
      ]);
      if (standalone) await symlink((await findExecutable('git'))!, join(tools, 'git'));
      await writeFile(
        join(tools, 'gh'),
        `#!${process.execPath}
if (process.argv.includes('token') && process.env.POSTBOX_TEST_GH_HELPER_ONLY) process.exit(1);
process.stdout.write(process.argv.includes('token') ? 'verified-gh\\n' : 'username=x-access-token\\npassword=verified-gh\\n');
`,
        { mode: 0o700 },
      );
      await writeFile(
        join(tools, 'claude'),
        `#!${process.execPath}
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(promptFile)}, prompt);
  fs.writeFileSync('change.txt', 'from the CLI\\n');
  execFileSync('git', ['add', 'change.txt']);
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'CLI worker']);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'worker-session', result: JSON.stringify({ outcome: 'completed', checks: [{ name: 'test', status: 'pass' }] }) }));
});
`,
        { mode: 0o700 },
      );
      const git = (...args: string[]) =>
        exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], {
          cwd: repository,
        });
      await git('init', '-b', 'main');
      await git('commit', '--allow-empty', '-m', 'Base');
      await git('clone', '--bare', repository, remote);
      if (pinState !== 'unpinned') {
        const pin = hash(charterMarkdown);
        if (pinState === 'valid') {
          if (
            !database
              .prepare("SELECT 1 FROM pragma_table_info('crew_run') WHERE name = 'charter_sha256'")
              .get()
          )
            database.exec('ALTER TABLE crew_run ADD COLUMN charter_sha256 TEXT');
          database
            .prepare('UPDATE crew_run SET charter_sha256 = ? WHERE tenant_id = ? AND id = ?')
            .run(pin, tenant, fixture.runId);
        } else {
          const baseSha = (await git('rev-parse', 'HEAD')).stdout.trim();
          database
            .prepare(
              `
        INSERT INTO run_git_state
          (tenant_id, crew_run_id, base_branch, base_sha, integration_branch, integration_sha, charter_sha256, updated_at)
        VALUES (?, ?, 'main', ?, ?, ?, ?, ?)
      `,
            )
            .run(
              tenant,
              fixture.runId,
              baseSha,
              `postbox/run-${fixture.runId}`,
              baseSha,
              pin,
              fixture.clock.now().toISOString(),
            );
        }
        if (pinState !== 'missing snapshot') {
          database.exec(`
          CREATE TABLE IF NOT EXISTS charter_snapshot (
            sha256 TEXT PRIMARY KEY, content TEXT NOT NULL, sources_json TEXT NOT NULL, created_at TEXT NOT NULL
          )
        `);
          database
            .prepare(
              'INSERT INTO charter_snapshot (sha256, content, sources_json, created_at) VALUES (?, ?, ?, ?)',
            )
            .run(
              pin,
              pinState === 'mismatched' ? 'Different charter bytes' : charterMarkdown,
              '[]',
              fixture.clock.now().toISOString(),
            );
        }
      }
      fixture.services.config.shared!.artifactOrigins!.push(origin);
      registerPoolJoinRoutes(
        app,
        new PoolInvitesService({
          coordinatorUrl: origin,
          binaryBaseUrl: `${origin}/binaries`,
          githubClientId: 'public-client-id',
          artifactDirectory: join(fixture.root, 'artifacts'),
          verifyGitHubIdentity: async (token) => {
            seen.push(token);
            return ['verified-oauth', 'verified-gh'].includes(token)
              ? { githubUserId: token === 'verified-gh' ? '42' : '41', githubLogin: 'teammate' }
              : null;
          },
          shared: fixture.shared,
          clock: fixture.clock,
          store,
          database,
          publicationRemote: () => remote,
        }),
      );
      await app.listen({ host: '127.0.0.1', port });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: localHome,
        PATH: standalone ? tools : [tools, process.env.PATH].join(delimiter),
        POSTBOX_HOME: postboxHome,
        POSTBOX_OPERATOR_CREDENTIAL_FILE: operator,
        POSTBOX_GITHUB_DEVICE_URL: `${oauthOrigin}/device`,
        POSTBOX_GITHUB_TOKEN_URL: `${oauthOrigin}/token`,
        POSTBOX_GIT_REMOTE: remote,
      };
      delete env.POSTBOX_SKILLS_DIR;
      const args = (subcommand: string[]) =>
        standalone ? subcommand : ['--import', 'tsx', cli, ...subcommand];
      const executable = standalone ?? process.execPath;
      const run = (subcommand: string[], overrides: NodeJS.ProcessEnv = {}) =>
        exec(executable, args(subcommand), { env: { ...env, ...overrides }, timeout: 25_000 });
      const invite = async () => {
        const { stdout } = await run([
          'invite',
          'create',
          '--repo',
          'owner/repo',
          '--roles',
          'dev',
          '--max-slots',
          '2',
          '--coordinator',
          origin,
        ]);
        const code = stdout.match(/\/join\/([\w-]{43})/)?.[1];
        expect(code).toBeDefined();
        expect(stdout).toContain('curl -fsSL');
        expect(stdout).toContain('postbox join');
        return code!;
      };
      const issuedCode = await invite();
      const prefix = pinState === 'unpinned' ? '-' : pinState === 'valid' ? '--' : '';
      const code = prefix ? prefix + 'A'.repeat(43 - prefix.length) : issuedCode;
      if (prefix) {
        const updated = database
          .prepare('UPDATE pool_invite SET code_hash = ? WHERE tenant_id = ? AND code_hash = ?')
          .run(hash(code), tenant, hash(issuedCode));
        expect(updated.changes).toBe(1);
      }
      const installer = await fetch(`${origin}/join/${code}`);
      expect(installer.headers.get('content-type')).toContain('text/x-shellscript');
      expect(await installer.text()).toContain('postbox-$platform');
      if (pinState === 'unpinned') {
        await expect(run(['join', origin, '--invite'])).rejects.toMatchObject({
          stderr: expect.stringContaining('--invite'),
        });
        await expect(run(['join', origin, '--invite', '--yes'])).rejects.toMatchObject({
          stderr: expect.stringContaining('--invite'),
        });
        await expect(
          run(['join', origin, '--invite', 'A'.repeat(43), '--unexpected']),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining('--unexpected'),
        });
        expect(seen).toEqual([]);
      }
      const joined = await run(['join', origin, '--invite', code, '--yes', '--slots', '2']);
      expect(joined.stdout).toContain('ABCD-1234');
      expect(seen).toEqual([
        '/device:public-client-id',
        '/token:public-client-id',
        'verified-oauth',
      ]);
      for (const name of ['config.json', 'credentials/scope']) {
        expect((await stat(join(postboxHome, name))).mode & 0o777).toBe(0o600);
      }
      if (pinState === 'unpinned') {
        for (const name of ['postbox', 'postbox-crew']) {
          const shipped = await readFile(
            join('bb-plugin-postbox', 'skills', name, 'SKILL.md'),
            'utf8',
          );
          for (const destination of ['.claude', '.codex']) {
            expect(
              await readFile(join(localHome, destination, 'skills', name, 'SKILL.md'), 'utf8'),
            ).toBe(shipped);
          }
        }
      }
      expect((await run(['preflight'])).stdout).toMatch(/git.*ready/i);
      expect((await run(['status'])).stdout).toContain('offline');
      await run(['pause']);
      expect((await run(['status'])).stdout).toContain('paused');
      daemon = spawn(executable, args(['up']), { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      daemon.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()));
      daemon.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString()));
      daemonExit = once(daemon, 'exit');
      await vi.waitFor(() => expect(output).toMatch(/paused/), { timeout: 15_000 });
      expect(fixture.store.getTask('shared:collaboration', task)?.state).toBe('ready');
      await run(['resume']);
      if (pinState === 'unpinned' || pinState === 'valid') {
        await vi.waitFor(
          () => expect(fixture.store.getTask(tenant, task)?.state, output).toBe('completed'),
          { timeout: 20_000 },
        );
        const prompt = await readFile(promptFile, 'utf8');
        if (pinState === 'valid') expect(prompt).toContain(charterMarkdown);
        else expect(prompt).not.toContain(charterMarkdown);
        expect((await git('--git-dir', remote, 'show-ref')).stdout).toContain('postbox/');
      } else {
        await vi.waitFor(() => expect(output).toContain('Run charter could not be verified'), {
          timeout: 12_000,
        });
        await expect(readFile(promptFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
        expect(fixture.store.getTask(tenant, task)?.state).toBe('claimed');
      }
      daemon.kill('SIGINT');
      expect(await daemonExit).toEqual([0, null]);
      expect((await run(['status'])).stdout).toContain('offline');
      if (pinState !== 'unpinned') return;
      await chmod(join(postboxHome, 'config.json'), 0o644);
      await expect(run(['preflight'])).rejects.toMatchObject({
        stderr: expect.stringContaining('0600'),
      });
      await chmod(join(postboxHome, 'config.json'), 0o600);

      const fallback = await invite();
      await run(['join', origin, '--invite', fallback, '--yes'], {
        POSTBOX_HOME: join(localHome, 'fallback'),
        POSTBOX_GITHUB_DEVICE_URL: `${oauthOrigin}/unavailable`,
        POSTBOX_TEST_GH_HELPER_ONLY: 'yes',
      });
      expect(seen.at(-1)).toBe('verified-gh');
    } finally {
      if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
        daemon.kill('SIGTERM');
        await daemonExit;
      }
      await app.close();
      store.close();
      oauth.closeAllConnections();
      await new Promise<void>((done) => oauth.close(() => done()));
      await fixture.close();
    }
  },
  90_000,
);

it('builds a directly executable client bundle with no server or native imports', async () => {
  await exec(process.execPath, ['scripts/build-client-binary.mjs'], { timeout: 20_000 });
  const executable = resolve('dist/postbox-client.mjs');
  const { stdout } = await exec(executable, ['--help'], { timeout: 15_000 });
  expect(stdout).toContain('postbox join');
  expect(stdout).toContain('postbox preflight');
}, 35_000);

it('binds artifact publication and run charter reads to the exact work lease', async () => {
  const fixture = await coordinationHarness('memory');
  const app = buildApp(fixture.services);
  const coordinatorUrl = 'http://127.0.0.1:4000';
  let client: Client | undefined;
  let bridge: ReturnType<typeof createPoolBridge> | undefined;
  try {
    registerPoolJoinRoutes(
      app,
      new PoolInvitesService({
        coordinatorUrl,
        binaryBaseUrl: coordinatorUrl,
        artifactDirectory: join(fixture.root, 'artifacts'),
        verifyGitHubIdentity: async () => null,
        shared: fixture.shared,
        clock: fixture.clock,
        store: fixture.store,
      }),
    );
    const invite = (await fixture.inbox('a', 'worker'))[0]!;
    const claim = await fixture.claim('a', invite, 'artifact-snapshot');
    expect(claim.status).toBe(200);
    const {
      assignmentId,
      token,
      sessionId,
      generation,
      processInstanceId,
      runId,
      taskId,
      attempt,
    } = claim.body as unknown as Assignment;
    const authority = {
      scopeId: 'scope',
      assignmentId,
      token,
      sessionId,
      generation,
      processInstanceId,
      runId,
      taskId,
      attempt,
    };
    const snapshot = {
      ...authority,
      manifest: '{}',
      evidence: '{}',
      files: [{ path: 'src/a.txt', bytes: Buffer.from('first').toString('base64') }],
    };
    const upload = (bearer: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: poolInviteContract.artifactUpload.path,
        headers: { authorization: `Bearer ${bearer}` },
        payload,
      });
    const readCharter = (bearer: string) =>
      app.inject({
        method: 'POST',
        url: poolInviteContract.runCharter.path,
        headers: { authorization: `Bearer ${bearer}` },
        payload: authority,
      });
    expect((await readCharter(tokens.other)).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
    const unpinned = await readCharter(tokens.contributor);
    expect(unpinned.statusCode, unpinned.body).toBe(200);
    expect(unpinned.json()).toEqual({ runId, charter: null });
    expect((await upload(tokens.other, snapshot)).json()).toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
    expect(
      (await upload(tokens.contributor, { ...snapshot, files: [{ path: '../unsafe', bytes: '' }] }))
        .statusCode,
    ).toBe(400);
    const accepted = await upload(tokens.contributor, snapshot);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const replay = await upload(tokens.contributor, snapshot);
    expect(replay.json()).toEqual(accepted.json());
    const credential = join(fixture.root, 'artifact-client-token');
    await writeFile(credential, tokens.contributor, { mode: 0o600 });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    client = new Client({ name: 'artifact-publisher', version: '1.0.0' });
    bridge = createPoolBridge(new URL(address), credential);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await bridge.connect(serverTransport);
    await client.connect(clientTransport);
    const mcp = await client.callTool({
      name: poolInviteContract.artifactUpload.tool,
      arguments: snapshot,
    });
    expect(mcp.isError).toBeFalsy();
    expect(mcp.content).toEqual([{ type: 'text', text: JSON.stringify(accepted.json()) }]);
    const mcpCharter = await client.callTool({
      name: poolInviteContract.runCharter.tool,
      arguments: authority,
    });
    expect(mcpCharter.isError).toBeFalsy();
    expect(mcpCharter.content).toEqual([{ type: 'text', text: JSON.stringify(unpinned.json()) }]);
    const changed = await upload(tokens.contributor, { ...snapshot, manifest: '{"changed":true}' });
    expect(changed.statusCode, changed.body).toBe(409);
    const source = new URL('src/a.txt', accepted.json().sourceUri);
    const bytes = await app.inject({ method: 'GET', url: source.pathname });
    expect(bytes.statusCode, bytes.body).toBe(200);
    expect(bytes.body).toBe('first');
  } finally {
    await client?.close();
    await bridge?.close();
    await app.close();
    await fixture.close();
  }
}, 20_000);
