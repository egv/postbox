import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { record } from '../adapters/providers/runtime';
import {
  DoctorQuerySchema,
  DoctorRepairRequestSchema,
  DoctorRepairResultSchema,
  DoctorReportSchema,
  DrainStatusSchema,
  type CrewDrainRequest,
  type DrainStatus,
} from '../contracts/doctor';
import { doctorExitCode } from '../domain/doctor';
import { poolHttpUrl, readPoolJson } from './pool-network';
import { missing, readLocalJson, readPrivate } from './postbox-files';

type Context = { home: string; env: NodeJS.ProcessEnv };
export type DoctorCliExitCode = ReturnType<typeof doctorExitCode>;

const commonOptions = { url: { type: 'string' }, json: { type: 'boolean' } } as const;
const drainPath = '/v1/crew/drain';
const defaultUrl = 'http://127.0.0.1:7000';
const requestTimeoutMs = 15_000;
const defaultWaitMs = 30_000;
const pollIntervalMs = 250;

class DoctorHttpError extends Error {
  constructor(
    readonly status: number,
    body: unknown,
  ) {
    const message = record(body)?.message;
    super(typeof message === 'string' ? message : `Postbox returned HTTP ${status}`);
  }
}

async function tokenFor({ home, env }: Context): Promise<string | undefined> {
  const credentialPath = env.POSTBOX_OPERATOR_CREDENTIAL_FILE;
  const token =
    env.POSTBOX_TOKEN ??
    (await readPrivate(resolve(credentialPath ?? join(home, 'operator-credential')))
      .then((value) => value.trim())
      .catch((error: unknown) => {
        if (credentialPath !== undefined || !missing(error)) throw error;
        return undefined;
      }));
  if (token !== undefined && !/^\S{1,8192}$/.test(token))
    throw new Error('Invalid Postbox bearer credential');
  return token;
}

async function doctorClient(context: Context, url: string | undefined, signal?: AbortSignal) {
  const { home, env } = context;
  let endpoint = url ?? env.POSTBOX_URL ?? env.POSTBOX_COORDINATOR_URL;
  if (endpoint === undefined) {
    const config = record(await readLocalJson(join(home, 'config.json')));
    if (config?.coordinatorUrl !== undefined && typeof config.coordinatorUrl !== 'string')
      throw new Error('Invalid Postbox coordinator URL');
    endpoint = config?.coordinatorUrl ?? defaultUrl;
  }
  const base = poolHttpUrl(endpoint);
  if (base.pathname !== '/') throw new Error('Expected a Postbox engine origin');
  const token = await tokenFor(context);

  return async <Schema extends TSchema>(
    path: string,
    schema: Schema,
    body?: object,
    requestSignal = signal,
  ): Promise<Static<Schema>> => {
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        'x-postbox-actor': env.POSTBOX_ACTOR ?? 'postbox-cli',
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout,
    });
    if (!response.ok)
      throw new DoctorHttpError(
        response.status,
        await readPoolJson(response).catch(() => undefined),
      );
    const value = await readPoolJson(response);
    if (!Value.Check(schema, value)) throw new Error('Invalid Postbox response');
    return value;
  };
}

function terminalText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

function print(value: object, text: string[], json?: boolean): void {
  process.stdout.write(`${json ? JSON.stringify(value) : terminalText(text.join('\n'))}\n`);
}

function printError(error: unknown): void {
  const message = error instanceof Error ? error.message : 'Postbox request failed';
  process.stderr.write(`postbox: ${terminalText(message)}\n`);
}

export function doctorCliUsageError(message: string): 3 {
  printError(new Error(message));
  return 3;
}

async function repair(args: string[], context: Context, signal?: AbortSignal): Promise<0 | 1> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...commonOptions, repo: { type: 'string' }, revision: { type: 'string' } },
  });
  const [reportId, findingId] = positionals;
  const input = {
    reportId,
    findingId,
    revision: /^\d+$/.test(values.revision ?? '') ? Number(values.revision) : NaN,
    repoPath: values.repo ? resolve(values.repo) : values.repo,
  };
  if (positionals.length !== 2 || !Value.Check(DoctorRepairRequestSchema, input))
    throw new Error('Expected postbox doctor repair <reportId> <findingId> --revision <revision>');

  const request = await doctorClient(context, values.url, signal);
  const result = await request('/v1/doctor/repair', DoctorRepairResultSchema, input);
  print(
    result,
    [
      result.applied
        ? `Applied repair ${result.findingId}`
        : `Repair ${result.findingId} unapplied`,
      `Revision ${result.newRevision}`,
    ],
    values.json,
  );
  return result.applied ? 0 : 1;
}

export async function runDoctorCli(
  args: string[],
  context: Context,
  signal?: AbortSignal,
): Promise<DoctorCliExitCode> {
  const isRepair = args[0] === 'repair';
  try {
    if (isRepair) return await repair(args.slice(1), context, signal);
    const { values } = parseArgs({
      args,
      options: { ...commonOptions, repo: { type: 'string' }, scope: { type: 'string' } },
    });
    const query = {
      scope: values.scope,
      repoPath: values.repo ? resolve(values.repo) : values.repo,
    };
    if (!Value.Check(DoctorQuerySchema, query))
      throw new Error('Expected --scope sqlite|repo|host|pool and a non-empty --repo path');
    const params = new URLSearchParams();
    if (query.scope) params.set('scope', query.scope);
    if (query.repoPath) params.set('repoPath', query.repoPath);
    const request = await doctorClient(context, values.url, signal);
    const report = await request(
      params.size ? `/v1/doctor?${params}` : '/v1/doctor',
      DoctorReportSchema,
    );
    print(
      report,
      [
        `Doctor ${report.status} (report ${report.reportId}, revision ${report.revision})`,
        `Upgrade ready ${report.upgradeReady ? 'yes' : 'no'}`,
        ...report.contextTools.map(
          ({ name, required, executablePath, available }) =>
            `  ${name} (${required ? 'required' : 'advisory'}) ${executablePath ?? (available ? 'available' : 'missing')}`,
        ),
        ...report.findings.flatMap((finding) => [
          `[${finding.severity}] ${finding.scope} / ${finding.code} — ${finding.title}`,
          `  Observed ${finding.observed}`,
          `  Expected ${finding.expected}`,
          `  Impact ${finding.impact}`,
          ...(finding.repairCommand === null ? [] : [`  ${finding.repairCommand}`]),
        ]),
      ],
      values.json,
    );
    return doctorExitCode(report.status);
  } catch (error) {
    printError(error);
    return isRepair && error instanceof DoctorHttpError && error.status === 409
      ? 1
      : doctorExitCode('error');
  }
}

function waitMilliseconds(value: string | undefined): number {
  if (value === undefined) return defaultWaitMs;
  const duration = Number(value);
  if (!/^\d+$/.test(value) || duration <= 0 || duration > 2_147_483_647)
    throw new Error('--timeout-ms must be an integer between 1 and 2147483647');
  return duration;
}

function drainText(status: DrainStatus): string[] {
  return [
    `Drain ${status.draining ? 'armed' : 'inactive'}`,
    ...(status.reason ? [`Reason ${status.reason}`] : []),
    `Upgrade ready ${status.upgradeReady ? 'yes' : 'no'}`,
    `Active runs ${status.activeRuns}, active members ${status.activeMembers}, spawning members ${status.spawningMembers}`,
  ];
}

export async function runDrainCli(
  args: string[],
  context: Context,
  signal?: AbortSignal,
): Promise<DoctorCliExitCode> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        ...commonOptions,
        arm: { type: 'boolean' },
        resume: { type: 'boolean' },
        status: { type: 'boolean' },
        reason: { type: 'string' },
        wait: { type: 'boolean' },
        'timeout-ms': { type: 'string' },
      },
    });
    const flags = (['arm', 'resume', 'status'] as const).filter((action) => values[action]);
    if (flags.length > 1) throw new Error('Choose one of --arm, --resume, or --status');
    const action = flags[0] ?? (values.reason !== undefined || values.wait ? 'arm' : 'status');
    if (values['timeout-ms'] !== undefined && !values.wait)
      throw new Error('--timeout-ms requires --wait');
    const timeoutMs = waitMilliseconds(values['timeout-ms']);
    const input = { action, reason: values.reason } satisfies CrewDrainRequest;
    const request = await doctorClient(context, values.url, signal);
    const deadline = values.wait ? AbortSignal.timeout(timeoutMs) : undefined;
    const waitSignal =
      signal && deadline ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);
    let status: DrainStatus | undefined;
    try {
      status = await request(
        drainPath,
        DrainStatusSchema,
        action === 'status' ? undefined : input,
        waitSignal,
      );
      while (values.wait && !status.upgradeReady) {
        status = await request(drainPath, DrainStatusSchema, undefined, waitSignal);
        if (!status.upgradeReady) await delay(pollIntervalMs, undefined, { signal: waitSignal });
      }
    } catch (error) {
      if (!deadline?.aborted || waitSignal?.reason !== deadline.reason) throw error;
    }

    if (status) print(status, drainText(status), values.json);
    else printError(new Error('Timed out waiting for drain readiness'));
    return values.wait && !status?.upgradeReady ? 2 : 0;
  } catch (error) {
    printError(error);
    return doctorExitCode('error');
  }
}
