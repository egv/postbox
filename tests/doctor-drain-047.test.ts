import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Value } from '@sinclair/typebox/value';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPostbox } from '../src/cli/postbox';
import { loadConfig } from '../src/config/config';
import { validInputHttp } from '../src/contracts/crew-input';
import {
  DoctorFindingSchema,
  DoctorReportSchema,
  type DoctorFinding,
  type DoctorReport,
  type DrainStatus,
} from '../src/contracts/doctor';
import { buildOpenApiDocument } from '../src/contracts/openapi';
import { FakeClock } from '../src/domain/clock';
import type { IdentityRecord } from '../src/domain/crew-input';
import { DEFAULT_TENANT, type CrewMember, type CrewRun } from '../src/domain/types';
import { buildApp } from '../src/http/app';
import { createMcpServer } from '../src/mcp/server';
import { buildServices } from '../src/services/container';
import { FakeProjectResolver } from '../src/services/project-resolver';
import { FakeSpawner } from '../src/services/spawner';
import { FakeThreadResolver } from '../src/services/thread-resolver';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import type { Store } from '../src/store/store';
import { callTool, callToolExpectError } from './contract/harness';

const exec = promisify(execFile);
const doctorPath = '/v1/doctor';
const repairPath = '/v1/doctor/repair';
const drainPath = '/v1/crew/drain';
const startPath = '/v1/crew/runs';
const drainingMessage = 'engine is draining for maintenance';
const cleanup: Array<() => void | Promise<void>> = [];

function temporaryDirectory(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'postbox-doctor-047-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function inheritedSqliteStore(): SqliteStore {
  const path = join(temporaryDirectory(), 'inherited.sqlite');
  new SqliteStore(path).close();
  const db = new Database(path);
  try {
    db.exec('DELETE FROM crew_input_lineage');
  } finally {
    db.close();
  }
  return new SqliteStore(path);
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});

function fixture({
  store = new MemoryStore(),
  authMode = 'local',
  tenantId = DEFAULT_TENANT,
  seed,
}: {
  store?: Store;
  authMode?: 'local' | 'multi';
  tenantId?: string;
  seed?: (store: Store, repo: string, now: string) => void;
} = {}) {
  cleanup.push(() => store.close());
  const root = temporaryDirectory();
  const repo = join(root, 'repo');
  const charter = join(repo, '.postbox', 'charter');
  const configPath = join(repo, '.postbox', 'crew.yaml');
  mkdirSync(charter, { recursive: true });
  execFileSync('git', ['init', '--quiet', repo]);
  writeFileSync(configPath, 'maxParallelWorkers: 2\n');
  writeFileSync(
    join(charter, '10-verification.md'),
    '<!-- section: verification-commands (append) -->\nRun the fixture verification.\n',
  );

  vi.stubEnv('POSTBOX_REPO_ROOTS', repo);
  const clock = new FakeClock();
  const now = clock.now().toISOString();
  seed?.(store, repo, now);
  const projectResolver = new FakeProjectResolver({ [repo]: 'prj_doctor_fixture' });
  const services = buildServices(
    loadConfig({ AUTH_MODE: authMode }),
    store,
    clock,
    new FakeSpawner(),
    undefined,
    new FakeThreadResolver(),
    projectResolver,
  );
  const operator = services.credentials.provision(tenantId, 'Doctor operator', 'human');
  const app = buildApp(services, { forceCloseConnections: true });
  cleanup.push(() => app.close());

  const request = (
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    payload?: object,
    actorId = operator.actorId,
  ) =>
    app.inject({
      method,
      url,
      headers:
        authMode === 'multi'
          ? { authorization: `Bearer ${operator.token}` }
          : { 'x-postbox-actor': actorId },
      ...(payload === undefined ? {} : { payload }),
    });

  async function mcp() {
    const server = createMcpServer(services, { tenantId, actorId: operator.actorId });
    cleanup.push(() => server.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'doctor-fixture', version: '1.0.0' });
    cleanup.push(() => client.close());
    await client.connect(clientTransport);
    return client;
  }

  async function listen(): Promise<NodeJS.ProcessEnv> {
    return {
      POSTBOX_URL: await app.listen({ host: '127.0.0.1', port: 0 }),
      POSTBOX_TOKEN: operator.token,
    };
  }

  async function start() {
    const response = await request('POST', startPath, {
      brief: 'Doctor fixture run',
      workingContext: { repoPath: repo },
    });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<CrewRun>();
  }

  return {
    app,
    store,
    root,
    repo,
    charter,
    configPath,
    now,
    projectResolver,
    request,
    mcp,
    listen,
    start,
    operatorId: operator.actorId,
  };
}

function crewRun(
  store: Store,
  repo: string,
  now: string,
  id: string,
  state: CrewRun['state'],
  tenantId = DEFAULT_TENANT,
): CrewRun {
  const run: CrewRun = {
    id,
    tenantId,
    state,
    brief: 'Retained fixture',
    workingContext: { repoPath: repo, isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  store.insertCrewRun(run);
  return run;
}

function crewMember(
  store: Store,
  run: CrewRun,
  id: string,
  state: CrewMember['state'],
  role = 'worker',
): CrewMember {
  const member: CrewMember = {
    id,
    tenantId: run.tenantId,
    crewRunId: run.id,
    role,
    state,
    bbThreadId: null,
    lastHeartbeatAt: run.createdAt,
    currentActivity: null,
    createdAt: run.createdAt,
  };
  store.insertCrewMember(member);
  return member;
}

function identity(store: Store, member: CrewMember, value: IdentityRecord): void {
  store.saveInput({
    kind: 'identity',
    tenantId: member.tenantId,
    runId: member.crewRunId,
    key: member.id,
    index: 'unresolved',
    memberIndex: member.id,
    value,
  });
}

function orphanedReservation(h: ReturnType<typeof fixture>) {
  const run = crewRun(h.store, h.repo, h.now, 'terminal-run', 'done');
  const member = crewMember(h.store, run, 'retired-worker', 'dead');
  const reservationId = 'orphaned-reservation';
  h.store.insertReservation({
    id: reservationId,
    tenantId: run.tenantId,
    crewRunId: run.id,
    holderActorId: member.id,
    path: 'example.txt',
    state: 'held',
    createdAt: h.now,
    releasedAt: null,
  });
  return { run, member, reservationId };
}

function finding(report: DoctorReport, code: string): DoctorFinding {
  const result = report.findings.find((item) => item.code === code);
  if (!result) throw new Error(`Missing ${code} in ${JSON.stringify(report.findings)}`);
  return result;
}

function repairInput(report: DoctorReport, code: string) {
  return {
    reportId: report.reportId,
    revision: report.revision,
    findingId: finding(report, code).id,
  };
}

async function runCli(args: string[], env: NodeJS.ProcessEnv) {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const code = await runPostbox(args, env);
    return {
      code,
      stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(''),
      stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
    };
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
}

describe('doctor and drain (047)', () => {
  it('publishes the new operations and component schemas in OpenAPI', () => {
    const response = (name: string) => ({
      content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
    });
    expect(buildOpenApiDocument()).toMatchObject({
      paths: {
        '/doctor': {
          get: {
            operationId: 'postbox_doctor',
            parameters: [
              { name: 'scope', in: 'query' },
              { name: 'repoPath', in: 'query' },
            ],
            responses: { '200': response('DoctorReport') },
          },
        },
        '/doctor/repair': {
          post: {
            operationId: 'postbox_doctor_repair',
            requestBody: response('DoctorRepairRequest'),
            responses: { '200': response('DoctorRepairResult'), '409': response('Error') },
          },
        },
        '/crew/drain': {
          get: { responses: { '200': response('DrainStatus') } },
          post: {
            operationId: 'postbox_crew_drain',
            requestBody: response('CrewDrainRequest'),
            responses: { '200': response('DrainStatus') },
          },
        },
      },
      components: {
        schemas: {
          DoctorQuery: { $id: 'DoctorQuery' },
          DoctorFinding: { $id: 'DoctorFinding' },
          ContextToolStatus: { $id: 'ContextToolStatus' },
          ProcessMemorySummary: { $id: 'ProcessMemorySummary' },
          DoctorReport: { $id: 'DoctorReport' },
          DoctorRepairRequest: { $id: 'DoctorRepairRequest' },
          DoctorRepairResult: { $id: 'DoctorRepairResult' },
          DrainStatus: { $id: 'DrainStatus' },
          CrewDrainRequest: { $id: 'CrewDrainRequest' },
        },
      },
    });
  });

  it('reports the same clean health and tool inventory over HTTP, MCP, and the CLI', async () => {
    const h = fixture({ store: new SqliteStore(':memory:') });
    const mcp = await h.mcp();
    const response = await h.request('GET', `${doctorPath}?repoPath=${encodeURIComponent(h.repo)}`);
    expect(response.statusCode, response.body).toBe(200);
    const viaHttp = response.json<DoctorReport>();
    const viaMcp = await callTool<DoctorReport>(mcp, 'postbox_doctor', { repoPath: h.repo });

    const env = await h.listen();
    const { stdout } = await exec(
      process.execPath,
      ['--import', 'tsx', resolve('src/cli/postbox.ts'), 'doctor', '--repo', h.repo, '--json'],
      { env: { ...process.env, ...env }, timeout: 15_000 },
    );
    const viaCli = JSON.parse(stdout) as DoctorReport;
    // Process memory is sampled per request and does not change diagnostic revision.
    const { processMemory, ...stable } = viaHttp;
    expect(processMemory?.rssBytes).toBeGreaterThan(0);
    for (const report of [viaHttp, viaMcp, viaCli]) {
      expect(Value.Check(DoctorReportSchema, report)).toBe(true);
      expect(report).toMatchObject(stable);
      expect(report.processMemory?.rssBytes).toBeGreaterThan(0);
    }
    expect(viaHttp.status).toBe('clean');
    expect(viaHttp.upgradeReady).toBe(true);
    expect(viaHttp.findings.every(({ severity }) => severity === 'info')).toBe(true);
    expect(viaHttp.contextTools.map(({ name }) => name)).toEqual(['git', 'gh', 'rg', 'ast-grep']);
    expect(viaHttp.contextTools[0]).toMatchObject({ name: 'git', required: true, available: true });
    const csv = await h.request('GET', `${doctorPath}?scope=sqlite,pool`);
    const repeated = await h.request('GET', `${doctorPath}?scope=sqlite&scope=pool`);
    expect(csv.statusCode).toBe(200);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual(csv.json());
  });

  it('requires an executable git on PATH and treats missing optional tools as advisory', async () => {
    const h = fixture();
    const bin = join(h.root, 'bin');
    mkdirSync(bin);
    const git = join(bin, 'git');
    writeFileSync(git, '#!/bin/sh\nexit 97\n', { mode: 0o644 });
    vi.stubEnv('PATH', bin);

    const diagnose = async () => {
      const response = await h.request('GET', `${doctorPath}?scope=host`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<DoctorReport>();
    };
    const missing = await diagnose();
    expect(missing.status).toBe('findings');
    expect(missing.contextTools[0]).toMatchObject({
      name: 'git',
      required: true,
      available: false,
    });
    expect(missing.findings.filter(({ severity }) => severity === 'error')).toEqual([
      expect.objectContaining({
        code: 'MISSING_CONTEXT_TOOL',
        observed: 'No executable git on PATH',
      }),
    ]);

    chmodSync(git, 0o755);
    const advisory = await diagnose();
    expect(advisory.revision).not.toBe(missing.revision);
    expect(advisory.status).toBe('clean');
    expect(advisory.contextTools[0]).toEqual({
      name: 'git',
      required: true,
      available: true,
      executablePath: git,
    });
    expect(advisory.findings).toHaveLength(3);
    expect(advisory.findings.every(({ severity }) => severity === 'info')).toBe(true);
  });

  it('identifies incomplete lineage, stale reservations, identity locks, unknown dispatches, and pool state', async () => {
    const store = inheritedSqliteStore();
    const h = fixture({ store });
    const { member } = orphanedReservation(h);
    identity(store, member, { state: 'ambiguous', threadId: 'thr_retired_fixture' });
    const planning = crewRun(store, h.repo, h.now, 'unsettled-run', 'planning');
    const pending = crewMember(store, planning, 'pending-planner', 'spawning', 'planner');
    identity(store, pending, { state: 'pending' });
    store.saveInput({
      kind: 'launch',
      tenantId: planning.tenantId,
      runId: planning.id,
      key: 'planner-launch',
      value: {
        role: 'planner',
        lane: 0,
        token: 'fixture-dispatch',
        memberId: pending.id,
        generation: 1,
        session: 'fixture',
        recovery: 0,
        due: Date.parse(h.now),
        state: 'unknown',
      },
    });
    store.putSharedSession({
      tenantId: DEFAULT_TENANT,
      scopeId: 'scope',
      actorId: 'contributor',
      sessionId: 'stale-session',
      credentialId: 'fixture-credential',
      userId: 'fixture-user',
      poolId: 'fixture-pool',
      generation: 1,
      hostId: 'fixture-host',
      agentId: 'fixture-agent',
      bootId: 'fixture-boot',
      roles: ['worker'],
      capabilities: [],
      workspaceIds: [],
      maxConcurrent: 1,
      runnerType: 'cli',
      provider: 'codex',
      expiresAt: h.now,
      status: 'suspect',
      activity: '',
      createdAt: h.now,
      updatedAt: h.now,
    });
    store.upsertSlotQuotaState(DEFAULT_TENANT, 'fixture-node', {
      provider: 'codex',
      state: 'paused_limit',
      utilizationPct: null,
      resetsAt: null,
      reason: 'Quota fixture',
      updatedAt: h.now,
    });

    const response = await h.request('GET', `${doctorPath}?scope=sqlite,pool`);
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json<DoctorReport>();
    expect(store.attributableCrewIdentity).toBe(false);
    expect(report.status).toBe('findings');
    expect(report.upgradeReady).toBe(false);
    expect(report.findings).toHaveLength(7);
    expect(report.findings.every((item) => Value.Check(DoctorFindingSchema, item))).toBe(true);
    for (const code of ['ORPHANED_FILE_RESERVATION', 'AMBIGUOUS_CREW_IDENTITY']) {
      expect(finding(report, code)).toMatchObject({
        scope: 'sqlite',
        severity: 'warning',
        repairable: true,
        repairCommand: expect.stringContaining(`--revision ${report.revision}`),
      });
    }
    for (const code of [
      'UNBLESSED_IDENTITY_LINEAGE',
      'UNRESOLVED_CREW_IDENTITY',
      'UNKNOWN_LAUNCH_DISPATCH',
    ])
      expect(finding(report, code)).toMatchObject({
        scope: 'sqlite',
        repairable: false,
        repairCommand: null,
      });
    for (const code of ['STALE_CONTRIBUTOR_SESSION', 'CONTRIBUTOR_QUOTA_WINDOW'])
      expect(finding(report, code)).toMatchObject({ scope: 'pool', repairable: false });

    const refusal = await h.request(
      'POST',
      repairPath,
      repairInput(report, 'UNRESOLVED_CREW_IDENTITY'),
    );
    expect(refusal.statusCode).toBe(409);
    expect(refusal.json()).toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('not repairable'),
    });
    expect(store.input('identity', pending.tenantId, planning.id, pending.id)?.value.state).toBe(
      'pending',
    );
    expect(
      (await h.request('GET', `${doctorPath}?scope=sqlite,pool`)).json<DoctorReport>().revision,
    ).toBe(report.revision);
  });

  it('refuses to bless inherited lineage even with no unresolved SQLite rows', async () => {
    const store = inheritedSqliteStore();
    const h = fixture({ store });
    expect(store.attributableCrewIdentity).toBe(false);
    expect(store.listInput('identity', { tenantId: DEFAULT_TENANT, index: 'unresolved' })).toEqual(
      [],
    );
    const diagnosis = await h.request('GET', `${doctorPath}?scope=sqlite`);
    expect(diagnosis.statusCode, diagnosis.body).toBe(200);
    const report = diagnosis.json<DoctorReport>();

    const code = 'UNBLESSED_IDENTITY_LINEAGE';
    const refusal = await h.request('POST', repairPath, repairInput(report, code));
    expect(refusal.statusCode, refusal.body).toBe(409);
    expect(refusal.json()).toMatchObject({ code: 'CONFLICT', message: /not repairable/ });
    expect(finding(report, code)).toMatchObject({ repairable: false, repairCommand: null });
    expect(store.attributableCrewIdentity).toBe(false);
  });

  it.each([undefined, 'not/a/thread/id'])(
    'retains a finished member’s ambiguous identity with unusable child ID %s',
    async (threadId) => {
      const store = inheritedSqliteStore();
      const h = fixture({ store });
      const run = crewRun(store, h.repo, h.now, 'inherited-run', 'done');
      const member = crewMember(store, run, 'inherited-member', 'finished');
      const value: IdentityRecord = { state: 'ambiguous', ...(threadId && { threadId }) };
      identity(store, member, value);
      const unresolved = { tenantId: DEFAULT_TENANT, index: 'unresolved' };
      const before = store.listInput('identity', unresolved);
      expect(before).toHaveLength(1);
      const diagnosis = await h.request('GET', `${doctorPath}?scope=sqlite`);
      expect(diagnosis.statusCode, diagnosis.body).toBe(200);
      const report = diagnosis.json<DoctorReport>();

      const code = 'AMBIGUOUS_CREW_IDENTITY';
      const refusal = await h.request('POST', repairPath, repairInput(report, code));
      expect(refusal.statusCode, refusal.body).toBe(409);
      expect(refusal.json()).toMatchObject({ code: 'CONFLICT', message: /not repairable/ });
      expect(finding(report, code)).toMatchObject({ repairable: false, repairCommand: null });
      expect(store.listInput('identity', unresolved)).toEqual(before);
    },
  );

  it.each([
    {
      name: 'malformed YAML',
      introduce: (h: ReturnType<typeof fixture>) => writeFileSync(h.configPath, 'roles: ['),
      observed: /invalid UTF-8 YAML/,
    },
    {
      name: 'crew YAML over 32 KiB',
      introduce: (h: ReturnType<typeof fixture>) =>
        writeFileSync(h.configPath, `maxParallelWorkers: 2\n# ${'x'.repeat(32_768)}\n`),
      observed: /exceeds the 32768-byte limit/,
    },
    {
      name: 'a compiled charter over 32 KiB',
      introduce: (h: ReturnType<typeof fixture>) => {
        for (const section of ['alpha', 'beta'])
          writeFileSync(
            join(h.charter, `${section}.md`),
            `<!-- section: ${section} -->\n${'x'.repeat(18_000)}\n`,
          );
      },
      observed: /CHARTER_OVER_BUDGET/,
    },
    {
      name: 'crew YAML linked outside the repository',
      introduce: (h: ReturnType<typeof fixture>) => {
        const target = join(h.root, 'outside.yaml');
        writeFileSync(target, 'maxParallelWorkers: 2\n');
        unlinkSync(h.configPath);
        symlinkSync(target, h.configPath);
      },
      observed: /symlink/i,
    },
    {
      name: 'a charter linked outside the repository',
      introduce: (h: ReturnType<typeof fixture>) => {
        const target = join(h.root, 'outside.md');
        writeFileSync(target, '<!-- section: linked -->\nExternal fixture.\n');
        symlinkSync(target, join(h.charter, '90-linked.md'));
      },
      observed: /symlink/i,
    },
  ])('rejects $name as a non-repairable repository finding', async ({ introduce, observed }) => {
    const h = fixture();
    introduce(h);
    const response = await h.request(
      'GET',
      `${doctorPath}?scope=repo&repoPath=${encodeURIComponent(h.repo)}`,
    );
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json<DoctorReport>();
    expect(report.status).toBe('findings');
    expect(finding(report, 'INVALID_REPO_CONFIG')).toMatchObject({
      scope: 'repo',
      severity: 'error',
      observed: expect.stringMatching(observed),
      repairable: false,
    });
  });

  it('refuses stale HTTP and MCP repairs and atomically releases and settles current findings', async () => {
    const h = fixture({ store: new SqliteStore(':memory:') });
    const mcp = await h.mcp();
    const { run, member, reservationId } = orphanedReservation(h);
    const childThreadId = 'thr_unresolved_fixture';
    identity(h.store, member, { state: 'ambiguous', threadId: childThreadId });
    h.store.insertReservation({
      id: 'operator-reservation',
      tenantId: DEFAULT_TENANT,
      crewRunId: null,
      holderActorId: h.operatorId,
      path: 'current-work.txt',
      state: 'held',
      createdAt: h.now,
      releasedAt: null,
    });
    const read = async () => {
      const response = await h.request('GET', `${doctorPath}?scope=sqlite`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<DoctorReport>();
    };
    const first = await read();
    const stale = repairInput(first, 'ORPHANED_FILE_RESERVATION');
    h.store.updateCrewRun({ ...run, brief: 'Retained fixture updated' });

    const rejected = await h.request('POST', repairPath, stale);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('STALE_DOCTOR_REVISION'),
    });
    expect(await callToolExpectError(mcp, 'postbox_doctor_repair', stale)).toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('STALE_DOCTOR_REVISION'),
    });
    expect(h.store.getReservation(DEFAULT_TENANT, reservationId)?.state).toBe('held');
    expect(h.store.input('identity', DEFAULT_TENANT, run.id, member.id)?.value.state).toBe(
      'ambiguous',
    );

    const current = await read();
    expect(current.revision).not.toBe(first.revision);
    const reservation = repairInput(current, 'ORPHANED_FILE_RESERVATION');
    const applied = await h.request('POST', repairPath, reservation);
    expect(applied.statusCode, applied.body).toBe(200);
    const next = await read();
    expect(applied.json()).toEqual({
      applied: true,
      findingId: reservation.findingId,
      newRevision: next.revision,
    });
    expect(next.revision).not.toBe(current.revision);
    expect(h.store.getReservation(DEFAULT_TENANT, reservationId)?.state).toBe('released');
    expect(h.store.getReservation(DEFAULT_TENANT, 'operator-reservation')?.state).toBe('held');
    expect(next.findings.map(({ code }) => code)).toEqual(['AMBIGUOUS_CREW_IDENTITY']);

    const ambiguous = repairInput(next, 'AMBIGUOUS_CREW_IDENTITY');
    const result = await callTool(mcp, 'postbox_doctor_repair', ambiguous);
    const clean = await read();
    expect(result).toEqual({
      applied: true,
      findingId: ambiguous.findingId,
      newRevision: clean.revision,
    });
    expect(clean.revision).not.toBe(next.revision);
    expect(
      h.store.listInput('identity', { tenantId: DEFAULT_TENANT, index: 'unresolved' }),
    ).toEqual([]);
    expect(h.store.input('identity', DEFAULT_TENANT, run.id, member.id)?.value.state).toBe(
      'quarantined',
    );
    expect(h.store.input('thread', DEFAULT_TENANT, '', childThreadId)?.value).toEqual({
      memberId: member.id,
      quarantined: true,
    });
    expect(clean).toMatchObject({ status: 'clean', findings: [], upgradeReady: true });
  });

  it('fences the three start surfaces while existing workers and operators finish their work', async () => {
    const h = fixture();
    const mcp = await h.mcp();
    const work = await h.start();
    const control = await h.start();
    const workPath = `${startPath}/${work.id}`;
    const controlPath = `${startPath}/${control.id}`;
    const role = (name: string) =>
      h.store.listCrewMembers(work.id).find((member) => member.role === name)!.id;
    const plan = await h.request(
      'PUT',
      `${workPath}/plan`,
      { tasks: [{ id: 'one', description: 'Finish fixture' }] },
      role('planner'),
    );
    expect(plan.statusCode, plan.body).toBe(200);

    const arm = { action: 'arm', reason: 'r13 upgrade' };
    const armed = await h.request('POST', drainPath, arm);
    expect(armed.statusCode, armed.body).toBe(200);
    expect(armed.json()).toMatchObject({ draining: true, reason: arm.reason, upgradeReady: false });
    expect(armed.json<DrainStatus>().activeRuns).toBeGreaterThan(0);
    expect(armed.json<DrainStatus>().activeMembers).toBeGreaterThan(0);
    const mcpArm = { ...arm, reason: 'r13 restart' };
    const armedViaMcp = await callTool<DrainStatus>(mcp, 'postbox_crew_drain', mcpArm);
    expect(armedViaMcp).toEqual({ ...armed.json<DrainStatus>(), reason: mcpArm.reason });
    expect((await h.request('GET', drainPath)).json()).toEqual(armedViaMcp);

    const start = { brief: 'Fenced fixture', workingContext: { repoPath: h.repo } };
    const fromThread = { brief: 'Fenced thread fixture', threadId: 'thr_fixture' };
    for (const [url, payload] of [
      [startPath, start],
      [`${startPath}/from-thread`, fromThread],
    ] as const) {
      const blocked = await h.request('POST', url, payload);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toMatchObject({ code: 'CONFLICT', message: drainingMessage });
    }
    const nativeStart = await h.app.inject({
      method: 'POST',
      url: `${startPath}/from-thread`,
      headers: {
        'x-postbox-actor': h.operatorId,
        'x-postbox-supervisor-proof': 'fixture-proof',
      },
      payload: fromThread,
    });
    expect(nativeStart.statusCode).toBe(409);
    expect(nativeStart.json()).toMatchObject({ code: 'CONFLICT', message: drainingMessage });
    expect(validInputHttp('ProtectedStartConflict', nativeStart.json())).toBe(true);
    expect(await callToolExpectError(mcp, 'postbox_crew_start', start)).toEqual({
      code: 'CONFLICT',
      message: drainingMessage,
    });

    const worker = role('worker');
    const claimed = await h.request('POST', `${workPath}/tasks/claim`, undefined, worker);
    expect(claimed.statusCode, claimed.body).toBe(200);
    const task = claimed.json<{ id: string; attempt: number }>();
    const taskPath = `${workPath}/tasks/${encodeURIComponent(task.id)}`;
    expect(
      (await h.request('POST', '/v1/presence/heartbeat', { currentActivity: 'finishing' }, worker))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await h.request(
          'POST',
          `${taskPath}/outcome`,
          { outcome: 'completed', expectedAttempt: task.attempt },
          worker,
        )
      ).statusCode,
    ).toBe(200);
    const review = await h.request(
      'POST',
      `${taskPath}/reviews`,
      {
        decision: 'SHIP',
        feedback: 'Fixture verified',
        expectedAttempt: task.attempt,
      },
      role('reviewer'),
    );
    expect(review.statusCode, review.body).toBe(200);
    expect(h.store.getCrewRun(DEFAULT_TENANT, work.id)?.state).toBe('done');
    expect((await h.request('POST', `${controlPath}/pause`)).statusCode).toBe(202);
    expect((await h.request('POST', `${controlPath}/cancel`)).statusCode).toBe(202);
    expect((await h.request('GET', `${doctorPath}?scope=sqlite`)).statusCode).toBe(200);

    const ready = await h.request('GET', drainPath);
    expect(ready.json()).toMatchObject({
      draining: true,
      upgradeReady: true,
      activeRuns: 0,
      activeMembers: 0,
      spawningMembers: 0,
    });
    expect(await callTool(mcp, 'postbox_crew_drain', {})).toEqual(ready.json());
    expect(await callTool(mcp, 'postbox_crew_drain', { action: 'resume' })).toMatchObject({
      draining: false,
    });
    expect((await h.request('POST', startPath, start)).statusCode).toBe(201);
  });

  it('rejects a start that was resolving its project when drain armed', async () => {
    const h = fixture();
    const resolveProject = h.projectResolver.resolve.bind(h.projectResolver);
    const projectLookup = vi
      .spyOn(h.projectResolver, 'resolve')
      .mockImplementationOnce(async (repoPath) => {
        const armed = await h.request('POST', drainPath, { action: 'arm' });
        expect(armed.statusCode, armed.body).toBe(200);
        expect(armed.json()).toMatchObject({ draining: true, upgradeReady: true });
        return resolveProject(repoPath);
      });

    const blocked = await h.request('POST', startPath, {
      brief: 'Resolve before attempting admission',
      workingContext: { repoPath: h.repo },
    });
    expect(projectLookup).toHaveBeenCalledWith(h.repo);
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({ code: 'CONFLICT', message: drainingMessage });
    expect(h.store.listCrewRuns(DEFAULT_TENANT)).toEqual([]);
  });

  it.each([
    ['MemoryStore', () => new MemoryStore()],
    ['SqliteStore', () => new SqliteStore(join(temporaryDirectory(), 'engine.sqlite'))],
  ] as const)(
    'uses engine-wide %s readiness with tenant-scoped counts in multi-auth mode',
    async (_label, openStore) => {
      const h = fixture({
        store: openStore(),
        authMode: 'multi',
        tenantId: 'tenant-b',
        seed(store, repo, now) {
          const run = crewRun(store, repo, now, 'foreign-planning', 'planning', 'tenant-a');
          crewMember(store, run, 'foreign-planner', 'active', 'planner');
        },
      });
      const mcp = await h.mcp();
      const armed = await h.request('POST', drainPath, { action: 'arm' });
      expect(armed.statusCode, armed.body).toBe(200);
      const scoped = { draining: true, activeRuns: 0, activeMembers: 0, spawningMembers: 0 };
      expect(armed.json()).toMatchObject({ ...scoped, upgradeReady: false });
      const planner = h.store.getCrewMember('tenant-a', 'foreign-planner')!;
      h.store.updateCrewMember({ ...planner, state: 'finished' });
      expect(await callTool(mcp, 'postbox_crew_drain', {})).toMatchObject({
        ...scoped,
        upgradeReady: true,
      });
    },
  );

  it('returns doctor and repair exit codes over the real HTTP listener', async () => {
    const h = fixture();
    const env = await h.listen();
    const clean = await runCli(['doctor', '--scope', 'sqlite', '--json'], env);
    expect(clean.code).toBe(0);
    const { run, reservationId } = orphanedReservation(h);
    const diagnose = () => runCli(['doctor', '--scope', 'sqlite', '--json'], env);
    const repair = (report: DoctorReport) => {
      const input = repairInput(report, 'ORPHANED_FILE_RESERVATION');
      return runCli(
        [
          'doctor',
          'repair',
          input.reportId,
          input.findingId,
          '--revision',
          String(input.revision),
          '--json',
        ],
        env,
      );
    };
    const unhealthy = await diagnose();
    expect(unhealthy.code).toBe(1);
    const stale = JSON.parse(unhealthy.stdout) as DoctorReport;
    h.store.updateCrewRun({ ...run, brief: 'Bump revision' });
    const conflict = await repair(stale);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toMatch(/STALE_DOCTOR_REVISION/);
    expect(h.store.getReservation(DEFAULT_TENANT, reservationId)?.state).toBe('held');
    const fresh = JSON.parse((await diagnose()).stdout) as DoctorReport;
    const applied = await repair(fresh);
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true });

    expect((await runCli(['doctor', '--scope', 'repo', '--json'], env)).code).toBe(2);
    expect((await runCli(['doctor', '--scope', 'invalid'], env)).code).toBe(3);
    expect((await runCli(['doctor'], { ...env, POSTBOX_URL: 'http://127.0.0.1:0' })).code).toBe(3);
  });

  it('waits for the first ready poll and returns the timeout code while busy', async () => {
    const h = fixture();
    let settleOnArm = false;
    let polls = 0;
    h.app.addHook('onResponse', (request, _reply, done) => {
      if (request.routeOptions.url === drainPath) {
        if (request.method === 'GET') polls += 1;
        if (request.method === 'POST' && settleOnArm) {
          for (const run of h.store.listCrewRuns(DEFAULT_TENANT)) {
            for (const member of h.store.listCrewMembers(run.id))
              h.store.updateCrewMember({ ...member, state: 'finished' });
            h.store.updateCrewRun({ ...run, state: 'done' });
          }
        }
      }
      done();
    });
    await h.start();
    const env = await h.listen();
    const args = ['drain', '--arm', '--reason', 'r13 upgrade', '--wait', '--json'];
    const timeout = await runCli([...args, '--timeout-ms', '500'], env);
    expect(timeout.code).toBe(2);
    expect(JSON.parse(timeout.stdout)).toMatchObject({ draining: true, upgradeReady: false });
    settleOnArm = true;
    const previousPolls = polls;
    const ready = await runCli([...args, '--timeout-ms', '5000'], env);
    expect(ready.code).toBe(0);
    expect(polls).toBeGreaterThan(previousPolls);
    expect(JSON.parse(ready.stdout)).toMatchObject({ draining: true, upgradeReady: true });
  });

  it('applies the wait deadline to an incomplete initial status response', async () => {
    const server = createServer((_request, reply) => {
      reply.writeHead(200, { 'content-type': 'application/json' });
      reply.write('{');
    }).listen(0, '127.0.0.1');
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((complete, reject) =>
        server.close((error) => (error ? reject(error) : complete())),
      );
    });
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const result = await runCli(['drain', '--status', '--wait', '--timeout-ms', '150', '--json'], {
      POSTBOX_URL: `http://127.0.0.1:${port}`,
      POSTBOX_TOKEN: 'deadline-fixture',
    });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/Timed out waiting for drain readiness/);
  });
});
