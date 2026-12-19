import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { systemClock, type Clock } from '../domain/clock';

export const DEFAULT_OVERNIGHT_IDLE_GRACE_MS = 30_000;
export const DEFAULT_OVERNIGHT_ARCHIVE_KEY_ENV = 'POSTBOX_OVERNIGHT_ARCHIVE_KEY';

export interface OvernightArchiveEnvelope {
  version: 1;
  algorithm: 'aes-256-gcm';
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
  plaintextSha256: string;
  createdAt: string;
}

export interface OvernightLifecycleOptions {
  enabled?: boolean;
  idleGraceMs?: number;
  archivePath?: string;
  archiveKeyEnv?: string;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
}

const turnOutcomes = [
  'completed',
  'failed',
  'SHIP',
  'NEEDS_WORK',
  'MAJOR_RETHINK',
  'QA_PASS',
  'QA_FAIL',
  'quota_released',
] as const;

export interface OvernightTurnOutcome {
  outcome: (typeof turnOutcomes)[number];
  runId?: string;
  assignmentId?: string;
  taskId?: string;
  attempt?: number;
  at?: string;
  commitSha?: string;
  reviewedSha?: string;
}

export interface OvernightFailoverEvent {
  fromProvider: string;
  toProvider: string;
  resetsAt?: string | null;
  fallbackIndex?: number;
  reason?: 'primary_quota_hibernating';
  at?: string;
}

export interface OvernightActivity {
  turnOutcomes: readonly OvernightTurnOutcome[];
  failoverEvents: readonly OvernightFailoverEvent[];
}

export interface OvernightArchiveSummary extends OvernightActivity {
  startedAt: string;
  idleSince: string;
  drainedAt: string;
  counts: { turnOutcomes: number; failovers: number };
}

const idleStatuses = [
  'empty',
  'needs_human',
  'needs-author',
  'waiting_on_github_author',
  'waiting_on_operator_triage',
] as const;

export interface OvernightPoll {
  activeLeases: number;
  status: (typeof idleStatuses)[number] | 'claimable' | 'unavailable';
}

interface ArchiveWriteOptions {
  env?: NodeJS.ProcessEnv;
  credentialValues?: readonly string[];
}

function decodeBase64(value: string): Buffer {
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw new Error('Invalid archive base64');
  return decoded;
}

export function parseOvernightArchiveKey(value: string | undefined): Buffer {
  const key = value?.trim() ?? '';
  if (/^[a-f0-9]{64}$/i.test(key)) return Buffer.from(key, 'hex');
  if (/^[A-Za-z0-9+/]{43}=?$/.test(key)) return decodeBase64(key.padEnd(44, '='));
  throw new Error('Overnight archive key must be 32 bytes encoded as hex or base64');
}

function checkKey(key: Buffer): void {
  if (key.length !== 32) throw new Error('Overnight archive key must be 32 bytes');
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const isSha256 = /^[a-f0-9]{64}$/;
const gitSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const identifier = /^[a-z0-9][a-z0-9_.:-]{0,255}$/i;
const provider = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const credentialMarker =
  /(?:^|[_.:-])(?:gh[pousr]_|github_pat_|sk[-_]|xox[baprs]-|glpat-|authorization:|bearer:|basic:)/i;
const secretEnvName =
  /token|secret|password|credential|(?:^|_)(?:key|private|auth|authorization|passphrase|invite_code)(?:_|$)/i;

function archiveDate(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function nonnegativeInteger(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Project only structured metadata at each level. Provider output and runner configuration are absent. */
function projectSummary(
  summary: OvernightArchiveSummary,
  options: ArchiveWriteOptions,
  key: Buffer,
): OvernightArchiveSummary {
  const env = Object.entries(options.env ?? {});
  const keyHex = key.toString('hex');
  // Ordinary environment values can match public metadata such as commit SHAs.
  const secretFragments = [
    ...env.flatMap(([name, value]) => (value && secretEnvName.test(name) ? [value] : [])),
    ...(options.credentialValues ?? []),
    key.toString('base64').replace(/=+$/, ''),
  ].filter(Boolean);
  const field = (value: unknown, pattern: RegExp): string | undefined =>
    typeof value === 'string' &&
    pattern.test(value) &&
    !credentialMarker.test(value) &&
    !value.toLowerCase().includes(keyHex) &&
    !secretFragments.some((secret) => value.includes(secret))
      ? value
      : undefined;
  const startedAt = archiveDate(summary.startedAt);
  const idleSince = archiveDate(summary.idleSince);
  const drainedAt = archiveDate(summary.drainedAt);
  if (!startedAt || !idleSince || !drainedAt) throw new Error('Invalid overnight drain timestamps');
  const outcomes = summary.turnOutcomes
    .filter((entry) => turnOutcomes.includes(entry?.outcome))
    .map((entry) => ({
      outcome: entry.outcome,
      runId: field(entry.runId, identifier),
      assignmentId: field(entry.assignmentId, identifier),
      taskId: field(entry.taskId, identifier),
      attempt: nonnegativeInteger(entry.attempt),
      at: archiveDate(entry.at),
      commitSha: field(entry.commitSha, gitSha),
      reviewedSha: field(entry.reviewedSha, gitSha),
    }));
  const failovers = summary.failoverEvents.flatMap((entry) => {
    const fromProvider = field(entry?.fromProvider, provider);
    const toProvider = field(entry?.toProvider, provider);
    if (!fromProvider || !toProvider) return [];
    return [
      {
        fromProvider,
        toProvider,
        resetsAt: entry.resetsAt === null ? null : archiveDate(entry.resetsAt),
        fallbackIndex: nonnegativeInteger(entry.fallbackIndex),
        reason: entry.reason === 'primary_quota_hibernating' ? entry.reason : undefined,
        at: archiveDate(entry.at),
      },
    ];
  });
  return {
    startedAt,
    idleSince,
    drainedAt,
    turnOutcomes: outcomes,
    failoverEvents: failovers,
    counts: { turnOutcomes: outcomes.length, failovers: failovers.length },
  };
}

function archiveMetadata(envelope: OvernightArchiveEnvelope): Buffer {
  return Buffer.from(
    JSON.stringify([
      envelope.version,
      envelope.algorithm,
      envelope.createdAt,
      envelope.plaintextSha256,
    ]),
  );
}

function decryptArchive(value: unknown, key: Buffer): string {
  const envelope = value as Partial<OvernightArchiveEnvelope> | null;
  if (
    envelope?.version !== 1 ||
    envelope.algorithm !== 'aes-256-gcm' ||
    typeof envelope.ivBase64 !== 'string' ||
    typeof envelope.authTagBase64 !== 'string' ||
    typeof envelope.ciphertextBase64 !== 'string' ||
    typeof envelope.plaintextSha256 !== 'string' ||
    !isSha256.test(envelope.plaintextSha256) ||
    !archiveDate(envelope.createdAt)
  )
    throw new Error('Invalid overnight archive envelope');

  const iv = decodeBase64(envelope.ivBase64);
  const tag = decodeBase64(envelope.authTagBase64);
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid overnight archive IV or tag');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(archiveMetadata(envelope as OvernightArchiveEnvelope));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(decodeBase64(envelope.ciphertextBase64)),
    decipher.final(),
  ]);
  if (sha256(plaintext) !== envelope.plaintextSha256)
    throw new Error('Overnight archive digest mismatch');
  return plaintext.toString('utf8');
}

async function archiveParent(path: string): Promise<string> {
  const parent = dirname(path);
  if (!(await lstat(parent)).isDirectory() || (await realpath(parent)) !== parent)
    throw new Error('Overnight archive parent must be a directory without symlinks');
  return parent;
}

export async function readEncryptedOvernightArchive(
  path: string,
  key: Buffer,
): Promise<OvernightArchiveSummary> {
  checkKey(key);
  const target = resolve(path);
  await archiveParent(target);
  const entry = await lstat(target);
  if (!entry.isFile()) throw new Error('Overnight archive must be a regular file without symlinks');

  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.dev !== entry.dev ||
      info.ino !== entry.ino ||
      (info.mode & 0o777) !== 0o600 ||
      info.nlink !== 1 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error('Overnight archive must be an owner-private 0600 file');
    const plaintext = decryptArchive(JSON.parse(await file.readFile('utf8')), key);
    const summary = JSON.parse(plaintext) as OvernightArchiveSummary;
    if (JSON.stringify(projectSummary(summary, {}, key)) !== plaintext)
      throw new Error('Invalid overnight archive summary');
    return summary;
  } finally {
    await file.close();
  }
}

export async function writeEncryptedOvernightArchive(
  path: string,
  key: Buffer,
  summary: OvernightArchiveSummary,
  options: ArchiveWriteOptions = {},
): Promise<OvernightArchiveEnvelope> {
  checkKey(key);
  const target = resolve(path);
  const parent = await archiveParent(target);
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw new Error('Overnight archive destination already exists');

  const plaintext = JSON.stringify(
    projectSummary(summary, { ...options, env: options.env ?? process.env }, key),
  );
  const iv = randomBytes(12);
  const envelope: OvernightArchiveEnvelope = {
    version: 1,
    algorithm: 'aes-256-gcm',
    ivBase64: iv.toString('base64'),
    authTagBase64: '',
    ciphertextBase64: '',
    plaintextSha256: sha256(plaintext),
    createdAt: new Date().toISOString(),
  };
  const cipher = createCipheriv(envelope.algorithm, key, iv, { authTagLength: 16 });
  cipher.setAAD(archiveMetadata(envelope));
  envelope.ciphertextBase64 = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]).toString('base64');
  envelope.authTagBase64 = cipher.getAuthTag().toString('base64');

  const temporary = join(parent, `.postbox-overnight-${randomUUID()}`);
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(JSON.stringify(envelope) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    const verified = await readEncryptedOvernightArchive(temporary, key);
    if (JSON.stringify(verified) !== plaintext)
      throw new Error('Overnight archive verification failed');
    // Publish the verified file atomically, even when another writer selected the same path.
    await link(temporary, target);
  } finally {
    await unlink(temporary);
  }
  return envelope;
}

export class OvernightLifecycleController {
  readonly enabled: boolean;
  private readonly idleGraceMs: number;
  private readonly clock: Clock;
  private readonly startedAt: string;
  private idleSince?: number;
  private drainedAt?: string;
  private finishing?: Promise<OvernightArchiveEnvelope>;

  constructor(private readonly options: OvernightLifecycleOptions = {}) {
    this.enabled = options.enabled ?? false;
    this.idleGraceMs = options.idleGraceMs ?? DEFAULT_OVERNIGHT_IDLE_GRACE_MS;
    if (nonnegativeInteger(this.idleGraceMs) === undefined)
      throw new Error('Overnight idle grace period must be a nonnegative integer');
    this.clock = options.clock ?? systemClock;
    this.startedAt = this.clock.now().toISOString();
  }

  /** Report each poll. An unsuccessful check for work interrupts the idle grace period. */
  observePoll(poll: OvernightPoll): boolean {
    if (!Number.isSafeInteger(poll.activeLeases) || poll.activeLeases < 0)
      throw new Error('Invalid overnight active lease count');
    this.drainedAt = undefined;
    if (
      !this.enabled ||
      poll.activeLeases > 0 ||
      !idleStatuses.some((status) => status === poll.status)
    ) {
      this.idleSince = undefined;
      return false;
    }
    const now = this.clock.now();
    if (this.idleSince === undefined || now.getTime() < this.idleSince)
      this.idleSince = now.getTime();
    if (now.getTime() - this.idleSince < this.idleGraceMs) return false;
    this.drainedAt = now.toISOString();
    return true;
  }

  /** Supply runtime credential values that are sourced outside the configured environment. */
  async finish(
    activity: OvernightActivity,
    credentialValues?: readonly string[],
  ): Promise<OvernightArchiveEnvelope> {
    if (this.idleSince === undefined || !this.drainedAt)
      throw new Error('Overnight runner has not confirmed idle drain');
    const env = this.options.env ?? process.env;
    const key = parseOvernightArchiveKey(
      env[this.options.archiveKeyEnv ?? DEFAULT_OVERNIGHT_ARCHIVE_KEY_ENV],
    );
    const path = this.options.archivePath ?? `postbox-overnight-${randomUUID()}.json`;
    this.finishing ??= writeEncryptedOvernightArchive(
      path,
      key,
      {
        ...activity,
        startedAt: this.startedAt,
        idleSince: new Date(this.idleSince).toISOString(),
        drainedAt: this.drainedAt,
        counts: {
          turnOutcomes: activity.turnOutcomes.length,
          failovers: activity.failoverEvents.length,
        },
      },
      { env, credentialValues },
    ).catch((error: unknown) => {
      this.finishing = undefined;
      throw error;
    });
    return this.finishing;
  }
}
