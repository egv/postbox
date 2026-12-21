import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { sharedDefinition } from '../contracts/shared';
import type { VerificationCandidateIdentity, VerificationCandidateReceipt } from '../domain/shared';
import { canonicalCrewPayload } from '../store/store';
import { gitIsAncestor, optionalGitRef, runGit, runGitBuffer, validSha } from './git-guards';

/**
 * Local storage, retention, cleanup, and durability audit (A3):
 *
 * - Bare repositories live at `<postboxHome>/repos/<owner>/<repo>`.
 * - Ephemeral worktree slots live at `<postboxHome>/worktrees/<owner>/<repo>/slot-<N>`
 *   with sibling lease files `.slot-<N>.lease`. Both `release(..., { interrupted: true })`
 *   and `recoverSlot()` forcibly remove the worktree directory and lease file after
 *   writing a mutable `refs/postbox/rescue/...` ref (which advances via old-OID updates).
 * - `RetentionService` (`src/services/retention.ts`) only ages out undrained coordinator
 *   message deliveries; it never touches Git candidate refs or local receipt files.
 * - `GeneratedStorageService` (`src/services/generated-storage.ts`) only tracks
 *   soft-budgeted reusable generated storage pools with `automaticDeletion: false`.
 * - `PoolInvitesService` (`src/services/pool-invites.ts`) stores uploaded post-verification
 *   source/evidence snapshots under `<artifactDirectory>/<hmacKey>.json` using exclusive
 *   `wx` staging + `link()`, only AFTER verification passes, with no automatic pruning.
 * - Candidate preservation (this module) stores:
 *     1. An immutable, non-integrated local Git ref created atomically with zero old-OID:
 *        `refs/postbox/candidates/<scopeSeg>/<runSeg>/<taskSeg>/a<attempt>/<commitSha>`
 *     2. An owner-private (`0o700` dirs, `0o600` file) durable local receipt written via
 *        exclusive `wx` staging + `fsync` + `link()` under a per-attempt `wx` lockfile:
 *        `<postboxHome>/candidates/<scopeSeg>/<runSeg>/<taskSeg>/a<attempt>.json`
 * - DURABILITY LIMIT: Storage is strictly `local_only` on the worker host filesystem.
 *   Candidate refs are NEVER pushed to `origin`, never merged into the integration branch,
 *   and never uploaded to the coordinator. Local disk loss, host deletion, manual deletion
 *   of `postboxHome`, or manual `git gc`/ref pruning on that host can lose preserved
 *   candidates. No automatic GC/pruning is performed by Postbox services.
 */

export const CANDIDATE_REF_PREFIX = 'refs/postbox/candidates/';
const MAX_RECEIPT_BYTES = 16_384;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_SOURCE_FILES = 10_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 10;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,125}[A-Za-z0-9_-]$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const DIFF_TREE_META = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])$/;

export interface CandidateAttemptLookup {
  scopeId: string;
  runId: string;
  taskId: string;
  workAttempt: number;
}

export interface CommittedSourceManifest {
  repositoryId: string;
  baseRevision: string;
  files: Array<{ path: string; digest: string; mode: 'file' | 'executable' | 'deleted' }>;
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

function validateSourcePath(path: string): void {
  if (
    path.length === 0 ||
    path.length > 1024 ||
    isAbsolute(path) ||
    path.includes('\\') ||
    path.includes('\0') ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '..' ||
          part === '.' ||
          part === '.git' ||
          part === '.aws' ||
          part === '.ssh' ||
          part.startsWith('.env'),
      )
  ) {
    throw new Error('Ungranted source path in committed candidate');
  }
}

/**
 * Encode an identifier into an injective Git ref segment matching A2's
 * `VerificationCandidateReceipt.ref` contract (no `:`, `%`, `..`, `.lock`,
 * leading/trailing dots, length 2..127 so total ref stays in [73, 512]).
 */
export function candidateRefSegment(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new Error('Invalid candidate ref segment input');
  }
  if (
    SAFE_SEGMENT.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.lock') &&
    !value.startsWith('x-')
  ) {
    return value;
  }
  return `x-${sha256(value)}`;
}

export function candidateAttemptRefPrefix(lookup: CandidateAttemptLookup): string {
  if (!Number.isSafeInteger(lookup.workAttempt) || lookup.workAttempt < 0) {
    throw new Error('Invalid candidate work attempt');
  }
  return (
    `${CANDIDATE_REF_PREFIX}` +
    `${candidateRefSegment(lookup.scopeId)}/` +
    `${candidateRefSegment(lookup.runId)}/` +
    `${candidateRefSegment(lookup.taskId)}/` +
    `a${lookup.workAttempt}`
  );
}

export function candidateGitRef(
  identity: Pick<CandidateAttemptLookup, 'scopeId' | 'runId' | 'taskId' | 'workAttempt'> & {
    commitSha: string;
  },
): string {
  if (!validSha(identity.commitSha)) throw new Error('Invalid candidate commit SHA');
  const ref = `${candidateAttemptRefPrefix(identity)}/${identity.commitSha}`;
  if (ref.length < 73 || ref.length > 512) throw new Error('Candidate ref length out of bounds');
  return ref;
}

export function candidateReceiptPath(postboxHome: string, lookup: CandidateAttemptLookup): string {
  if (!Number.isSafeInteger(lookup.workAttempt) || lookup.workAttempt < 0) {
    throw new Error('Invalid candidate work attempt');
  }
  return join(
    resolve(postboxHome),
    'candidates',
    candidateRefSegment(lookup.scopeId),
    candidateRefSegment(lookup.runId),
    candidateRefSegment(lookup.taskId),
    `a${lookup.workAttempt}.json`,
  );
}

function candidateLockPath(postboxHome: string, lookup: CandidateAttemptLookup): string {
  return candidateReceiptPath(postboxHome, lookup).replace(/\.json$/, '.lock');
}

export function computeCandidateReceiptDigest(payload: {
  candidate: VerificationCandidateIdentity;
  ref: string;
  durability: 'local_only';
  preservedAt: string;
}): string {
  return sha256(canonicalCrewPayload(payload));
}

export function sameCandidateIdentity(
  left: VerificationCandidateIdentity,
  right: VerificationCandidateIdentity,
): boolean {
  return (
    left.kind === right.kind &&
    left.scopeId === right.scopeId &&
    left.runId === right.runId &&
    left.taskId === right.taskId &&
    left.workAttempt === right.workAttempt &&
    left.originalProducerMemberId === right.originalProducerMemberId &&
    left.originalProducerUserId === right.originalProducerUserId &&
    left.baseSha === right.baseSha &&
    left.commitSha === right.commitSha &&
    left.treeSha === right.treeSha &&
    left.sourceDigest === right.sourceDigest
  );
}

function validateReceiptSchema(value: unknown): VerificationCandidateReceipt {
  const schema = sharedDefinition('VerificationCandidateReceipt');
  if (!Value.Check(schema, value)) {
    throw new Error('Invalid VerificationCandidateReceipt');
  }
  const receipt = value as VerificationCandidateReceipt;
  const expectedRef = candidateGitRef(receipt.candidate);
  if (receipt.ref !== expectedRef) {
    throw new Error('Candidate receipt ref does not match candidate identity');
  }
  const expectedDigest = computeCandidateReceiptDigest({
    candidate: receipt.candidate,
    ref: receipt.ref,
    durability: receipt.durability,
    preservedAt: receipt.preservedAt,
  });
  if (receipt.receiptDigest !== expectedDigest) {
    throw new Error('Candidate receipt digest mismatch');
  }
  return receipt;
}

async function statIfExists(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function assertPrivateCanonicalDir(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await realpath(path)) !== path ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new Error('Candidate receipt directory must be canonical and owner-private');
  }
}

async function ensurePrivateDirectory(path: string, stopAt: string): Promise<void> {
  const stat = await statIfExists(path);
  if (stat) {
    await assertPrivateCanonicalDir(path);
    return;
  }
  if (path !== stopAt) {
    const parent = dirname(path);
    if (parent !== path) await ensurePrivateDirectory(parent, stopAt);
  }
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await assertPrivateCanonicalDir(path);
}

async function verifyPrivateAncestors(path: string, root: string): Promise<boolean> {
  const rootStat = await statIfExists(root);
  if (!rootStat) return false;
  await assertPrivateCanonicalDir(root);
  const dirs: string[] = [];
  let current = dirname(path);
  while (current !== root) {
    dirs.unshift(current);
    const parent = dirname(current);
    if (parent === current) throw new Error('Candidate receipt path escaped root');
    current = parent;
  }
  for (const dir of dirs) {
    const stat = await statIfExists(dir);
    if (!stat) return false;
    await assertPrivateCanonicalDir(dir);
  }
  return true;
}

async function fsyncDirectory(dirPath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dirPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EISDIR' && code !== 'EBADF' && code !== 'EPERM') {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}

async function withCandidateAttemptLock<T>(
  root: string,
  lockPath: string,
  action: () => Promise<T>,
): Promise<T> {
  await ensurePrivateDirectory(dirname(lockPath), root);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (!handle) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        throw new Error('Candidate preservation lock is held for this attempt');
      }
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, LOCK_POLL_MS));
    }
  }
  try {
    return await action();
  } finally {
    await handle.close();
    await unlink(lockPath).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}

async function resolveGitTree(repositoryPath: string, revision: string): Promise<string> {
  const { stdout } = await runGit(repositoryPath, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${revision}^{tree}`,
  ]);
  const treeSha = stdout.trim();
  if (!validSha(treeSha)) throw new Error('Git did not resolve a tree SHA');
  return treeSha;
}

/**
 * Compute the canonical shared `SourceManifest` strictly from raw Git blobs in
 * `repositoryPath` for the pinned `(baseSha, commitSha)` commit pair.
 * Matches `collectSourceManifest`'s exact JSON shape, mode taxonomy, and sorting,
 * without reading live worktree bytes (which can drift via `.gitattributes`/filters).
 */
export async function computeCommittedSourceManifest(
  repositoryPath: string,
  repositoryId: string,
  baseSha: string,
  commitSha: string,
): Promise<CommittedSourceManifest> {
  if (typeof repositoryId !== 'string' || repositoryId.length === 0) {
    throw new Error('Repository ID is required for committed source manifest');
  }
  if (!validSha(baseSha) || !validSha(commitSha)) {
    throw new Error('Invalid commit coordinates for committed source manifest');
  }
  if (baseSha === commitSha || !(await gitIsAncestor(repositoryPath, baseSha, commitSha))) {
    throw new Error('Candidate commit does not advance its pinned base');
  }
  const { stdout } = await runGitBuffer(repositoryPath, [
    'diff-tree',
    '-r',
    '--no-commit-id',
    '--no-renames',
    '-z',
    '--raw',
    '--no-ext-diff',
    baseSha,
    commitSha,
    '--',
  ]);
  const entries: Array<{
    path: string;
    newMode: string;
    newOid: string;
    status: string;
  }> = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset < stdout.length) {
    const metaEnd = stdout.indexOf(0, offset);
    if (metaEnd === -1) throw new Error('Malformed Git diff-tree record');
    const meta = stdout.subarray(offset, metaEnd).toString('utf8');
    const pathEnd = stdout.indexOf(0, metaEnd + 1);
    if (pathEnd === -1) throw new Error('Malformed Git diff-tree path');
    const path = stdout.subarray(metaEnd + 1, pathEnd).toString('utf8');
    offset = pathEnd + 1;

    const match = DIFF_TREE_META.exec(meta);
    if (!match) throw new Error('Unexpected Git diff-tree entry format');
    const [, , newMode, , newOid, status] = match;
    if (!newMode || !newOid || !status) throw new Error('Incomplete Git diff-tree entry');
    validateSourcePath(path);
    if (seen.has(path)) throw new Error('Duplicate source path in committed candidate');
    seen.add(path);
    entries.push({ path, newMode, newOid, status });
  }
  if (entries.length === 0 || entries.length > MAX_SOURCE_FILES) {
    throw new Error('Invalid committed source file count');
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  const files: CommittedSourceManifest['files'] = [];
  for (const entry of entries) {
    if (entry.status === 'D') {
      files.push({ path: entry.path, digest: sha256(''), mode: 'deleted' });
      continue;
    }
    if (entry.newMode !== '100644' && entry.newMode !== '100755') {
      throw new Error('Committed candidate contains symlink or special Git entry');
    }
    if (!validSha(entry.newOid)) throw new Error('Invalid committed blob SHA');
    const { stdout: blob } = await runGitBuffer(repositoryPath, ['cat-file', 'blob', entry.newOid]);
    if (blob.length > MAX_SOURCE_BYTES) {
      throw new Error('Committed source file exceeds runner size limit');
    }
    files.push({
      path: entry.path,
      digest: sha256(blob),
      mode: entry.newMode === '100755' ? 'executable' : 'file',
    });
  }
  return {
    repositoryId,
    baseRevision: baseSha,
    files,
  };
}

export async function computeCommittedSourceDigest(
  repositoryPath: string,
  repositoryId: string,
  baseSha: string,
  commitSha: string,
): Promise<string> {
  const manifest = await computeCommittedSourceManifest(
    repositoryPath,
    repositoryId,
    baseSha,
    commitSha,
  );
  return sha256(canonicalCrewPayload(manifest));
}

export async function readCandidateReceipt(
  postboxHome: string,
  lookup: CandidateAttemptLookup,
): Promise<VerificationCandidateReceipt | null> {
  const home = resolve(postboxHome);
  const root = join(home, 'candidates');
  const receiptPath = candidateReceiptPath(home, lookup);
  if (!(await verifyPrivateAncestors(receiptPath, root))) return null;
  const entry = await statIfExists(receiptPath);
  if (!entry) return null;
  if (!entry.isFile() || entry.isSymbolicLink()) {
    throw new Error('Unsafe candidate receipt entry');
  }
  const file = await open(
    receiptPath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  let content: string;
  try {
    const status = await file.stat();
    if (
      !status.isFile() ||
      status.size > MAX_RECEIPT_BYTES ||
      (status.mode & 0o077) !== 0 ||
      (process.getuid && status.uid !== process.getuid()) ||
      (await realpath(receiptPath)) !== receiptPath
    ) {
      throw new Error('Candidate receipt must be an owner-private bounded regular file');
    }
    content = await file.readFile('utf8');
  } finally {
    await file.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('Candidate receipt is not valid JSON');
  }
  const receipt = validateReceiptSchema(parsed);
  if (
    receipt.candidate.scopeId !== lookup.scopeId ||
    receipt.candidate.runId !== lookup.runId ||
    receipt.candidate.taskId !== lookup.taskId ||
    receipt.candidate.workAttempt !== lookup.workAttempt
  ) {
    throw new Error('Candidate receipt identity does not match lookup key');
  }
  return receipt;
}

async function listAttemptCandidateRefs(
  repositoryPath: string,
  prefix: string,
): Promise<Array<{ ref: string; oid: string }>> {
  const { stdout } = await runGit(repositoryPath, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    `${prefix}/`,
  ]);
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [ref, oid] = line.split(' ');
      if (!ref || !oid) throw new Error('Invalid candidate ref listing');
      return { ref, oid };
    });
}

async function verifyCandidateRefInRepo(
  repositoryPath: string,
  candidate: VerificationCandidateIdentity,
  ref: string,
): Promise<void> {
  if (!ref.startsWith(CANDIDATE_REF_PREFIX)) {
    throw new Error('Candidate ref escaped immutable namespace');
  }
  if (ref !== candidateGitRef(candidate)) {
    throw new Error('Candidate ref does not match scoped identity');
  }
  const resolvedCommit = await optionalGitRef(repositoryPath, ref);
  if (resolvedCommit !== candidate.commitSha) {
    throw new Error('Candidate immutable ref does not resolve to expected commit');
  }
  const resolvedTree = await resolveGitTree(repositoryPath, ref);
  if (resolvedTree !== candidate.treeSha) {
    throw new Error('Candidate immutable ref does not resolve to expected tree');
  }
  if (
    candidate.baseSha === candidate.commitSha ||
    !(await gitIsAncestor(repositoryPath, candidate.baseSha, candidate.commitSha))
  ) {
    throw new Error('Candidate commit does not advance its pinned base');
  }
  const existingRefs = await listAttemptCandidateRefs(
    repositoryPath,
    candidateAttemptRefPrefix(candidate),
  );
  if (
    existingRefs.length !== 1 ||
    existingRefs[0]!.ref !== ref ||
    existingRefs[0]!.oid !== candidate.commitSha
  ) {
    throw new Error('Conflicting candidate refs exist for scoped attempt');
  }
}

async function writeValidatedCandidateArtifact(
  postboxHome: string,
  repositoryPath: string,
  candidate: VerificationCandidateIdentity,
  options: { preservedAt?: string },
): Promise<VerificationCandidateReceipt> {
  const preservedAt = options.preservedAt ?? new Date().toISOString();
  const home = resolve(postboxHome);
  const root = join(home, 'candidates');
  const receiptPath = candidateReceiptPath(home, candidate);
  const lockPath = candidateLockPath(home, candidate);
  const prefix = candidateAttemptRefPrefix(candidate);
  const ref = candidateGitRef(candidate);

  // Validate the FULL receipt schema, digest, and size BEFORE mutating anything.
  const payload = {
    candidate: { ...candidate },
    ref,
    durability: 'local_only' as const,
    preservedAt,
  };
  const receipt: VerificationCandidateReceipt = validateReceiptSchema({
    ...payload,
    receiptDigest: computeCandidateReceiptDigest(payload),
  });
  const body = JSON.stringify(receipt);
  if (Buffer.byteLength(body) > MAX_RECEIPT_BYTES) {
    throw new Error('Candidate receipt exceeds size limit');
  }

  await runGit(repositoryPath, ['check-ref-format', ref]);

  // Serialize per-attempt preservation so concurrent creators cannot strand conflicting refs.
  return withCandidateAttemptLock(root, lockPath, async () => {
    const existingReceipt = await readCandidateReceipt(home, candidate);
    if (existingReceipt) {
      if (
        !sameCandidateIdentity(existingReceipt.candidate, candidate) ||
        existingReceipt.ref !== ref
      ) {
        throw new Error('Candidate attempt is already preserved with a different identity');
      }
      await verifyCandidateRefInRepo(
        repositoryPath,
        existingReceipt.candidate,
        existingReceipt.ref,
      );
      return existingReceipt;
    }

    // Refuse to adopt ANY existing ref without a durable receipt (cannot prove producer/base/source).
    const existingRefs = await listAttemptCandidateRefs(repositoryPath, prefix);
    if (existingRefs.length > 0) {
      const sameCommit =
        existingRefs.length === 1 &&
        existingRefs[0]!.ref === ref &&
        existingRefs[0]!.oid === candidate.commitSha;
      throw new Error(
        sameCommit
          ? 'Candidate attempt ref already exists without a durable receipt; refusing to adopt orphan ref'
          : 'Candidate attempt ref already exists for a different commit',
      );
    }

    // Stage and fsync the pending receipt BEFORE creating the immutable Git ref.
    const parentDir = dirname(receiptPath);
    await ensurePrivateDirectory(parentDir, root);
    const pending = `${receiptPath}.${randomUUID()}.pending`;
    const file = await open(pending, 'wx', 0o600);
    try {
      try {
        await file.writeFile(body, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }

      // Atomic zero old-OID ref creation prevents overwrite at the Git level.
      await runGit(repositoryPath, [
        'update-ref',
        ref,
        candidate.commitSha,
        '0'.repeat(candidate.commitSha.length),
      ]);
      await verifyCandidateRefInRepo(repositoryPath, candidate, ref);

      // Exclusive link guarantees an existing receipt is never replaced.
      await link(pending, receiptPath);
    } finally {
      await unlink(pending).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
    await fsyncDirectory(parentDir);
    return receipt;
  });
}

export async function preserveCandidateArtifact(
  postboxHome: string,
  repositoryPath: string,
  candidate: VerificationCandidateIdentity,
  options: {
    repositoryId: string;
    preservedAt?: string;
  },
): Promise<VerificationCandidateReceipt> {
  if (candidate.kind !== 'candidate') throw new Error('Expected candidate identity');
  if (!SHA256_HEX.test(candidate.sourceDigest)) throw new Error('Invalid candidate source digest');
  if (
    !validSha(candidate.baseSha) ||
    !validSha(candidate.commitSha) ||
    !validSha(candidate.treeSha)
  ) {
    throw new Error('Invalid candidate Git coordinates');
  }
  const actualTree = await resolveGitTree(repositoryPath, candidate.commitSha);
  if (actualTree !== candidate.treeSha) {
    throw new Error('Candidate tree SHA does not match commit tree');
  }
  const committedSourceDigest = await computeCommittedSourceDigest(
    repositoryPath,
    options.repositoryId,
    candidate.baseSha,
    candidate.commitSha,
  );
  if (committedSourceDigest !== candidate.sourceDigest) {
    throw new Error('Candidate source digest does not match committed source manifest');
  }
  return writeValidatedCandidateArtifact(postboxHome, repositoryPath, candidate, {
    preservedAt: options.preservedAt,
  });
}

export async function preserveCommittedCandidate(
  postboxHome: string,
  repositoryPath: string,
  input: {
    scopeId: string;
    runId: string;
    taskId: string;
    workAttempt: number;
    originalProducerMemberId: string;
    originalProducerUserId: string;
    baseSha: string;
    commitSha: string;
    repositoryId: string;
    expectedSourceDigest?: string;
    preservedAt?: string;
  },
): Promise<VerificationCandidateReceipt> {
  if (!validSha(input.baseSha) || !validSha(input.commitSha)) {
    throw new Error('Invalid candidate Git coordinates');
  }
  const treeSha = await resolveGitTree(repositoryPath, input.commitSha);
  const committedSourceDigest = await computeCommittedSourceDigest(
    repositoryPath,
    input.repositoryId,
    input.baseSha,
    input.commitSha,
  );
  if (
    input.expectedSourceDigest !== undefined &&
    input.expectedSourceDigest !== committedSourceDigest
  ) {
    throw new Error('Candidate source digest does not match committed source manifest');
  }
  const candidate: VerificationCandidateIdentity = {
    kind: 'candidate',
    scopeId: input.scopeId,
    runId: input.runId,
    taskId: input.taskId,
    workAttempt: input.workAttempt,
    originalProducerMemberId: input.originalProducerMemberId,
    originalProducerUserId: input.originalProducerUserId,
    baseSha: input.baseSha,
    commitSha: input.commitSha,
    treeSha,
    sourceDigest: committedSourceDigest,
  };
  return writeValidatedCandidateArtifact(postboxHome, repositoryPath, candidate, {
    preservedAt: input.preservedAt,
  });
}

export async function verifyCandidateArtifact(
  postboxHome: string,
  repositoryPath: string,
  expected: VerificationCandidateIdentity,
  options?: { repositoryId?: string },
): Promise<VerificationCandidateReceipt> {
  const receipt = await readCandidateReceipt(postboxHome, expected);
  if (!receipt) {
    throw new Error('Preserved candidate receipt is missing');
  }
  if (!sameCandidateIdentity(receipt.candidate, expected)) {
    throw new Error('Preserved candidate identity mismatch');
  }
  await verifyCandidateRefInRepo(repositoryPath, receipt.candidate, receipt.ref);
  if (options?.repositoryId !== undefined) {
    const committedSourceDigest = await computeCommittedSourceDigest(
      repositoryPath,
      options.repositoryId,
      receipt.candidate.baseSha,
      receipt.candidate.commitSha,
    );
    if (committedSourceDigest !== receipt.candidate.sourceDigest) {
      throw new Error('Preserved candidate source digest does not match committed source manifest');
    }
  }
  return receipt;
}
