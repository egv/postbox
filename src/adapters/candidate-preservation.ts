import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, realpath, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { sharedDefinition } from '../contracts/shared';
import type {
  VerificationCandidateIdentity,
  VerificationCandidateReceipt,
  VerificationQaIdentity,
  VerificationStage,
  VerificationTargetIdentity,
} from '../domain/shared';
import {
  buildTrustedActualDiff,
  parseDiffTreeRawZ,
  sameTargetIdentity,
  type TrustedActualDiff,
} from '../domain/verification-diff';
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
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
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

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const FORBIDDEN_SOURCE_SEGMENTS = new Set([
  '.git',
  '.aws',
  '.ssh',
  '.gnupg',
  '.kube',
  '.azure',
  '.gcloud',
  '.docker',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'service-account.json',
]);
const FORBIDDEN_SOURCE_SUFFIX =
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|sqlite|sqlite3|db|db-wal|db-shm|db-journal)$/i;
const FORBIDDEN_CREDENTIAL_CONTENT = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bghp_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
];

/**
 * Decode raw Git path bytes strictly as UTF-8 and confirm exact byte round-trip.
 * Rejects invalid UTF-8 sequences and U+FFFD replacement lossy decoding.
 */
export function decodeStrictGitPath(bytes: Buffer, label: string): string {
  let decoded: string;
  try {
    decoded = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    throw new Error(`Invalid non-UTF-8 byte sequence in Git ${label}`);
  }
  if (!Buffer.from(decoded, 'utf8').equals(bytes)) {
    throw new Error(`Non-round-tripping UTF-8 byte sequence in Git ${label}`);
  }
  return decoded;
}

/**
 * Fail-closed check for unambiguous credential / private-key material in a
 * source-only verification bundle file payload.
 */
const APPROVED_SOURCE_BASENAMES = new Set([
  'Dockerfile',
  'Containerfile',
  'Makefile',
  'GNUmakefile',
  'Justfile',
  'Rakefile',
  'Gemfile',
  'Podfile',
  'Procfile',
  'Brewfile',
  'Vagrantfile',
  'LICENSE',
  'NOTICE',
  'COPYING',
  'AUTHORS',
  'CHANGELOG',
  'README',
  'CODEOWNERS',
  'OWNERS',
  'BUILD',
  'WORKSPACE',
  'Jenkinsfile',
  'Tiltfile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.dockerignore',
  '.eslintignore',
  '.prettierignore',
  '.npmignore',
  '.nvmrc',
  '.node-version',
  '.python-version',
  '.ruby-version',
  '.tool-versions',
  '.prettierrc',
  '.eslintrc',
  '.stylelintrc',
  '.browserslistrc',
]);

const APPROVED_SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.md',
  '.mdx',
  '.txt',
  '.rst',
  '.adoc',
  '.py',
  '.pyi',
  '.go',
  '.mod',
  '.sum',
  '.rs',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.cxx',
  '.hpp',
  '.hh',
  '.java',
  '.kt',
  '.kts',
  '.scala',
  '.swift',
  '.rb',
  '.php',
  '.cs',
  '.fs',
  '.fsx',
  '.dart',
  '.ex',
  '.exs',
  '.erl',
  '.hrl',
  '.clj',
  '.cljs',
  '.hs',
  '.ml',
  '.mli',
  '.lua',
  '.zig',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.bat',
  '.cmd',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.vue',
  '.svelte',
  '.astro',
  '.xml',
  '.xsd',
  '.xsl',
  '.svg',
  '.graphql',
  '.gql',
  '.proto',
  '.sql',
  '.hcl',
  '.tf',
  '.nix',
  '.cmake',
  '.mk',
  '.gradle',
  '.groovy',
  '.sbt',
  '.cabal',
  '.lock',
  '.patch',
  '.diff',
  '.snap',
  '.properties',
]);

export function assertAllowedSourceOnlyContent(bytes: Buffer, filePath: string): void {
  if (bytes.includes(0)) {
    throw new Error(`Binary NUL byte detected in source-only bundle entry: ${filePath}`);
  }
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    throw new Error(`Non-UTF-8 binary payload detected in source-only bundle entry: ${filePath}`);
  }
  for (const pattern of FORBIDDEN_CREDENTIAL_CONTENT) {
    if (pattern.test(text)) {
      throw new Error(
        `Forbidden credential material detected in source-only bundle entry: ${filePath}`,
      );
    }
  }
}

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

export async function resolveCommittedTreeSha(
  repositoryPath: string,
  revision: string,
): Promise<string> {
  return resolveGitTree(repositoryPath, revision);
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
    const path = decodeStrictGitPath(stdout.subarray(metaEnd + 1, pathEnd), 'diff-tree path');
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

/**
 * Read all validated changed paths (including deletions and both sides of
 * renames/copies) directly from immutable Git objects between two commits.
 * Caller must supply coordinator-authorized absolute `repositoryPath` and
 * pinned `baseSha` / `targetSha`.
 */
/**
 * Verify that `candidateSha` lies inclusively on the Git ancestry range
 * `ancestorSha <= candidateSha <= descendantSha` in a coordinator-authorized
 * absolute repository path.
 */
export async function isCommitOnAncestryRange(
  repositoryPath: string,
  ancestorSha: string,
  candidateSha: string,
  descendantSha: string,
): Promise<boolean> {
  if (
    typeof repositoryPath !== 'string' ||
    repositoryPath.trim().length === 0 ||
    !isAbsolute(repositoryPath)
  ) {
    throw new Error('Authorized absolute repository path is required for ancestry range check');
  }
  if (!validSha(ancestorSha) || !validSha(candidateSha) || !validSha(descendantSha)) {
    throw new Error('Invalid commit coordinates for ancestry range check');
  }
  return (
    (await gitIsAncestor(repositoryPath, ancestorSha, candidateSha)) &&
    (await gitIsAncestor(repositoryPath, candidateSha, descendantSha))
  );
}

export async function resolveTrustedDiffPaths(
  repositoryPath: string,
  baseSha: string,
  targetSha: string,
  options: { allowEmpty?: boolean } = {},
): Promise<string[]> {
  if (
    typeof repositoryPath !== 'string' ||
    repositoryPath.trim().length === 0 ||
    !isAbsolute(repositoryPath)
  ) {
    throw new Error('Authorized absolute repository path is required for trusted diff paths');
  }
  const { actualPaths } = await readRawDiffTreeEntries(repositoryPath, baseSha, targetSha, options);
  return actualPaths;
}

async function readRawDiffTreeEntries(
  repositoryPath: string,
  baseSha: string,
  targetSha: string,
  options: { allowEmpty?: boolean } = {},
) {
  if (!validSha(baseSha) || !validSha(targetSha)) {
    throw new Error('Invalid commit coordinates for trusted actual diff');
  }
  if (baseSha === targetSha || !(await gitIsAncestor(repositoryPath, baseSha, targetSha))) {
    throw new Error('Target commit does not advance its pinned base');
  }
  const { stdout } = await runGitBuffer(repositoryPath, [
    'diff-tree',
    '-r',
    '-M',
    '--no-commit-id',
    '-z',
    '--raw',
    '--no-ext-diff',
    baseSha,
    targetSha,
    '--',
  ]);
  const parsed = parseDiffTreeRawZ(stdout);
  if (!options.allowEmpty && parsed.entries.length === 0) {
    throw new Error('Trusted actual diff is empty for advancing commit');
  }
  return parsed;
}

/**
 * Resolve a trusted, complete actual diff (including deletions and both sides of
 * renames/copies) for an immutable work or review candidate directly from Git objects.
 * Verifies base ancestry, exact tree SHA, raw blob sourceDigest, and producer coordinates.
 */
export async function resolveTrustedCandidateDiff(
  repositoryPath: string,
  repositoryId: string,
  expected: VerificationCandidateIdentity,
): Promise<TrustedActualDiff> {
  if (
    typeof repositoryPath !== 'string' ||
    repositoryPath.trim().length === 0 ||
    !isAbsolute(repositoryPath)
  ) {
    throw new Error('Authorized absolute repository path is required for trusted candidate diff');
  }
  if (typeof repositoryId !== 'string' || repositoryId.length === 0) {
    throw new Error('Repository ID is required for trusted candidate diff');
  }
  if (
    expected.kind !== 'candidate' ||
    !expected.scopeId ||
    !expected.runId ||
    !expected.taskId ||
    !Number.isSafeInteger(expected.workAttempt) ||
    expected.workAttempt < 0 ||
    !expected.originalProducerMemberId ||
    !expected.originalProducerUserId
  ) {
    throw new Error('Invalid candidate identity coordinates for trusted diff');
  }
  if (!validSha(expected.baseSha) || !validSha(expected.commitSha) || !validSha(expected.treeSha)) {
    throw new Error('Invalid candidate Git coordinates for trusted diff');
  }
  const actualTreeSha = await resolveGitTree(repositoryPath, expected.commitSha);
  if (actualTreeSha !== expected.treeSha) {
    throw new Error('Candidate tree SHA does not match expected tree identity');
  }
  const { entries } = await readRawDiffTreeEntries(
    repositoryPath,
    expected.baseSha,
    expected.commitSha,
  );
  const actualSourceDigest = await computeCommittedSourceDigest(
    repositoryPath,
    repositoryId,
    expected.baseSha,
    expected.commitSha,
  );
  if (actualSourceDigest !== expected.sourceDigest) {
    throw new Error('Candidate source digest does not match committed source manifest');
  }
  return buildTrustedActualDiff({
    target: expected,
    baseSha: expected.baseSha,
    commitSha: expected.commitSha,
    treeSha: actualTreeSha,
    sourceDigest: actualSourceDigest,
    entries,
  });
}

/**
 * Resolve a trusted, complete actual diff (including deletions and both sides of
 * renames/copies) for an integrated QA commit directly from Git objects.
 * Verifies base ancestry and exact integrated tree SHA.
 */
export async function resolveTrustedQaDiff(
  repositoryPath: string,
  baseSha: string,
  expected: VerificationQaIdentity,
): Promise<TrustedActualDiff> {
  if (
    typeof repositoryPath !== 'string' ||
    repositoryPath.trim().length === 0 ||
    !isAbsolute(repositoryPath)
  ) {
    throw new Error('Authorized absolute repository path is required for trusted QA diff');
  }
  if (
    expected.kind !== 'integrated_qa' ||
    !expected.scopeId ||
    !expected.runId ||
    !Number.isSafeInteger(expected.qaAttempt) ||
    expected.qaAttempt < 0
  ) {
    throw new Error('Invalid integrated QA identity coordinates for trusted diff');
  }
  if (
    !validSha(baseSha) ||
    !validSha(expected.integratedCommitSha) ||
    !validSha(expected.integratedTreeSha)
  ) {
    throw new Error('Invalid integrated QA Git coordinates for trusted diff');
  }
  const actualTreeSha = await resolveGitTree(repositoryPath, expected.integratedCommitSha);
  if (actualTreeSha !== expected.integratedTreeSha) {
    throw new Error('Integrated QA tree SHA does not match expected tree identity');
  }
  const { entries } = await readRawDiffTreeEntries(
    repositoryPath,
    baseSha,
    expected.integratedCommitSha,
  );
  return buildTrustedActualDiff({
    target: expected,
    baseSha,
    commitSha: expected.integratedCommitSha,
    treeSha: actualTreeSha,
    entries,
  });
}

// --- C2b: source-only cross-host bundle validation, digests & safe extraction ---

export const SOURCE_BUNDLE_MAX_RAW_BYTES = 12 * 1024 * 1024;
export const SOURCE_BUNDLE_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024;

export interface VerificationSourceBundleEntry {
  readonly path: string;
  readonly bytes: string;
  readonly mode: 'file' | 'executable';
}

export interface VerificationSourceBundleMaterial {
  readonly transferKey: string;
  readonly stage?: VerificationStage;
  readonly target?: VerificationTargetIdentity;
  readonly bundleDigest: string;
  readonly sourceTreeManifestDigest: string;
  readonly coordinatorSourceAttestationDigest: string;
  readonly baseSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly sourceDigest: string;
  readonly files: readonly VerificationSourceBundleEntry[];
  readonly deletions: readonly string[];
}

export interface ExpectedSourceBundleBinding {
  readonly transferKey?: string;
  readonly stage: VerificationStage;
  readonly target: VerificationTargetIdentity;
  readonly requireTargetMetadata?: boolean;
}

export function assertSourceBundleBinding(
  bundle: VerificationSourceBundleMaterial,
  expected: ExpectedSourceBundleBinding,
): void {
  if (expected.transferKey !== undefined && bundle.transferKey !== expected.transferKey) {
    throw new Error('Source bundle transferKey binding mismatch');
  }
  if (
    expected.requireTargetMetadata &&
    (bundle.stage === undefined || bundle.target === undefined)
  ) {
    throw new Error('Source bundle target and stage binding metadata required');
  }
  if (bundle.stage !== undefined && bundle.stage !== expected.stage) {
    throw new Error('Source bundle stage binding mismatch');
  }
  if (bundle.target !== undefined && !sameTargetIdentity(bundle.target, expected.target)) {
    throw new Error('Source bundle target binding mismatch');
  }
  if (expected.target.kind === 'candidate') {
    if (
      bundle.baseSha !== expected.target.baseSha ||
      bundle.commitSha !== expected.target.commitSha ||
      bundle.treeSha !== expected.target.treeSha ||
      bundle.sourceDigest !== expected.target.sourceDigest
    ) {
      throw new Error('Source bundle Git coordinates binding mismatch with candidate target');
    }
  } else {
    if (
      bundle.commitSha !== expected.target.integratedCommitSha ||
      bundle.treeSha !== expected.target.integratedTreeSha
    ) {
      throw new Error('Source bundle Git coordinates binding mismatch with integrated_qa target');
    }
  }
}

const PACKFILE_SUFFIX = /\.(pack|idx|rev|bitmap)$/i;
const CANONICAL_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Guard ensuring a `local_only` candidate preservation receipt is never
 * treated as shared or retrievable from another host without authorized
 * coordinator-verified immutable transfer.
 */
export function assertCrossHostTransferableReceipt(
  receipt: VerificationCandidateReceipt,
): never | void {
  if (!receipt || typeof receipt !== 'object') {
    throw new Error('Candidate receipt is required');
  }
  if (receipt.durability === 'local_only') {
    throw new Error(
      'local_only candidate preservation receipt is not shared or transferable across hosts without authorized immutable bundle transfer',
    );
  }
  throw new Error(
    'Candidate receipt does not confer cross-host transfer authority without coordinator-verified immutable bundle',
  );
}

/**
 * Strictly validate a source-only bundle path for both ingress and egress.
 * Rejects absolute paths, traversal, NUL, backslashes, `.git/**`, `.aws/**`,
 * `.ssh/**`, `.env*`, and Git pack/index files.
 */
export function validateSourceOnlyBundlePath(filePath: string): void {
  validateSourcePath(filePath);
  const segments = filePath.split('/');
  for (const part of segments) {
    const lower = part.toLowerCase();
    if (FORBIDDEN_SOURCE_SEGMENTS.has(lower) || lower.startsWith('.env')) {
      throw new Error(`Forbidden credential or metadata path in source-only bundle: ${part}`);
    }
    if (FORBIDDEN_SOURCE_SUFFIX.test(part)) {
      throw new Error(`Forbidden key or user-data file in source-only bundle: ${part}`);
    }
    if (PACKFILE_SUFFIX.test(part)) {
      throw new Error('Git packfile or index entry is forbidden in source-only bundle');
    }
  }
  if (segments.includes('pack') && segments.includes('objects')) {
    throw new Error('Git objects/pack entry is forbidden in source-only bundle');
  }
  // Layer 2: affirmative default-deny source-only eligibility.
  const baseName = segments[segments.length - 1]!;
  if (!APPROVED_SOURCE_BASENAMES.has(baseName)) {
    const lastDot = baseName.lastIndexOf('.');
    const ext = lastDot > 0 ? baseName.slice(lastDot).toLowerCase() : '';
    if (!APPROVED_SOURCE_EXTENSIONS.has(ext)) {
      throw new Error(`Non-source or unapproved file in source-only bundle: ${filePath}`);
    }
  }
}

/**
 * Strictly validate regular-file entries and explicit deletions for a source-only
 * immutable verification bundle at both ingress and egress.
 */
export function validateSourceOnlyBundleEntries(
  files: readonly VerificationSourceBundleEntry[],
  deletions: readonly string[],
): {
  totalRawBytes: number;
  sortedFiles: VerificationSourceBundleEntry[];
  sortedDeletions: string[];
} {
  if (!Array.isArray(files) || !Array.isArray(deletions)) {
    throw new Error('Source-only bundle files and deletions must be arrays');
  }
  if (files.length + deletions.length === 0 || files.length + deletions.length > MAX_SOURCE_FILES) {
    throw new Error('Source-only bundle file count out of allowed range');
  }
  const seen = new Set<string>();
  let totalRawBytes = 0;
  const normalizedFiles: VerificationSourceBundleEntry[] = [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Invalid source-only bundle file entry');
    }
    if (entry.mode !== 'file' && entry.mode !== 'executable') {
      throw new Error('Source-only bundle permits only regular file or executable modes');
    }
    if (typeof entry.path !== 'string') {
      throw new Error('Invalid source-only bundle file path');
    }
    validateSourceOnlyBundlePath(entry.path);
    if (seen.has(entry.path)) {
      throw new Error('Duplicate path in source-only bundle');
    }
    if (typeof entry.bytes !== 'string' || !CANONICAL_BASE64.test(entry.bytes)) {
      throw new Error('Invalid base64 payload in source-only bundle');
    }
    const decoded = Buffer.from(entry.bytes, 'base64');
    if (decoded.toString('base64') !== entry.bytes) {
      throw new Error('Non-canonical base64 payload in source-only bundle');
    }
    if (decoded.length > MAX_SOURCE_BYTES) {
      throw new Error('Source-only bundle file exceeds per-file size limit');
    }
    totalRawBytes += decoded.length;
    if (totalRawBytes > SOURCE_BUNDLE_MAX_RAW_BYTES) {
      throw new Error('Source-only bundle exceeds maximum raw byte limit');
    }
    assertAllowedSourceOnlyContent(decoded, entry.path);
    seen.add(entry.path);
    normalizedFiles.push({ path: entry.path, bytes: entry.bytes, mode: entry.mode });
  }
  const normalizedDeletions: string[] = [];
  for (const delPath of deletions) {
    if (typeof delPath !== 'string') {
      throw new Error('Invalid source-only bundle deletion path');
    }
    validateSourceOnlyBundlePath(delPath);
    if (seen.has(delPath)) {
      throw new Error('Duplicate or conflicting deletion path in source-only bundle');
    }
    seen.add(delPath);
    normalizedDeletions.push(delPath);
  }
  normalizedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  normalizedDeletions.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    totalRawBytes,
    sortedFiles: normalizedFiles,
    sortedDeletions: normalizedDeletions,
  };
}

export function computeSourceTreeManifestDigest(
  files: readonly VerificationSourceBundleEntry[],
  deletions: readonly string[],
): string {
  const { sortedFiles, sortedDeletions } = validateSourceOnlyBundleEntries(files, deletions);
  return sha256(
    canonicalCrewPayload({
      files: sortedFiles.map((entry) => ({
        path: entry.path,
        mode: entry.mode,
        digest: sha256(Buffer.from(entry.bytes, 'base64')),
      })),
      deletions: sortedDeletions,
    }),
  );
}

export function computeSourceBundleDigest(params: {
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  files: readonly VerificationSourceBundleEntry[];
  deletions: readonly string[];
}): string {
  const { sortedFiles, sortedDeletions } = validateSourceOnlyBundleEntries(
    params.files,
    params.deletions,
  );
  return sha256(
    canonicalCrewPayload({
      baseSha: params.baseSha,
      commitSha: params.commitSha,
      treeSha: params.treeSha,
      sourceDigest: params.sourceDigest,
      files: sortedFiles,
      deletions: sortedDeletions,
    }),
  );
}

export function computeCoordinatorSourceAttestationDigest(params: {
  transferKey: string;
  bundleDigest: string;
  sourceTreeManifestDigest: string;
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
}): string {
  return sha256(
    canonicalCrewPayload({
      transferKey: params.transferKey,
      bundleDigest: params.bundleDigest,
      sourceTreeManifestDigest: params.sourceTreeManifestDigest,
      baseSha: params.baseSha,
      commitSha: params.commitSha,
      treeSha: params.treeSha,
      sourceDigest: params.sourceDigest,
    }),
  );
}

const LS_TREE_META = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})$/;

/**
 * Construct a complete approved source-only immutable tree bundle strictly from
 * raw Git blobs at `commitSha` (including unchanged regular base files and
 * excluding deletions), while keeping `sourceDigest` identical to C1a's
 * diff-tree delta manifest (`computeCommittedSourceDigest`).
 */
export async function buildSourceOnlyBundleFromGit(
  repositoryPath: string,
  repositoryId: string,
  baseSha: string,
  commitSha: string,
): Promise<{
  baseSha: string;
  commitSha: string;
  treeSha: string;
  sourceDigest: string;
  files: VerificationSourceBundleEntry[];
  deletions: string[];
}> {
  if (typeof repositoryId !== 'string' || repositoryId.length === 0) {
    throw new Error('Repository ID is required for source-only bundle');
  }
  if (!validSha(baseSha) || !validSha(commitSha)) {
    throw new Error('Invalid commit coordinates for source-only bundle');
  }
  if (baseSha === commitSha || !(await gitIsAncestor(repositoryPath, baseSha, commitSha))) {
    throw new Error('Candidate commit does not advance its pinned base');
  }
  const treeSha = await resolveGitTree(repositoryPath, commitSha);
  const { stdout: diffStdout } = await runGitBuffer(repositoryPath, [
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
  const deletions: string[] = [];
  const manifestEntries: CommittedSourceManifest['files'] = [];
  let diffOffset = 0;
  while (diffOffset < diffStdout.length) {
    const metaEnd = diffStdout.indexOf(0, diffOffset);
    if (metaEnd === -1) throw new Error('Malformed Git diff-tree record');
    const meta = diffStdout.subarray(diffOffset, metaEnd).toString('utf8');
    const pathEnd = diffStdout.indexOf(0, metaEnd + 1);
    if (pathEnd === -1) throw new Error('Malformed Git diff-tree path');
    const path = decodeStrictGitPath(diffStdout.subarray(metaEnd + 1, pathEnd), 'diff-tree path');
    diffOffset = pathEnd + 1;

    const match = DIFF_TREE_META.exec(meta);
    if (!match) throw new Error('Unexpected Git diff-tree entry format');
    const [, , newMode, , newOid, status] = match;
    if (!newMode || !newOid || !status) throw new Error('Incomplete Git diff-tree entry');
    validateSourceOnlyBundlePath(path);
    if (status === 'D') {
      deletions.push(path);
      manifestEntries.push({ path, digest: sha256(''), mode: 'deleted' });
      continue;
    }
    if (newMode !== '100644' && newMode !== '100755') {
      throw new Error('Source-only bundle forbids symlinks, submodules, and special Git modes');
    }
    if (!validSha(newOid)) throw new Error('Invalid committed blob SHA');
    const { stdout: blob } = await runGitBuffer(repositoryPath, ['cat-file', 'blob', newOid]);
    if (blob.length > MAX_SOURCE_BYTES) {
      throw new Error('Source-only bundle file exceeds per-file size limit');
    }
    const mode = newMode === '100755' ? 'executable' : 'file';
    manifestEntries.push({ path, digest: sha256(blob), mode });
  }

  const { stdout: treeStdout } = await runGitBuffer(repositoryPath, [
    'ls-tree',
    '-r',
    '-z',
    '--full-tree',
    commitSha,
  ]);
  const files: VerificationSourceBundleEntry[] = [];
  let totalRawBytes = 0;
  let treeOffset = 0;
  while (treeOffset < treeStdout.length) {
    const recordEnd = treeStdout.indexOf(0, treeOffset);
    if (recordEnd === -1) throw new Error('Malformed Git ls-tree record');
    const record = treeStdout.subarray(treeOffset, recordEnd);
    treeOffset = recordEnd + 1;
    const tabIdx = record.indexOf(0x09);
    if (tabIdx === -1) throw new Error('Malformed Git ls-tree tab separator');
    const meta = record.subarray(0, tabIdx).toString('utf8');
    const path = decodeStrictGitPath(record.subarray(tabIdx + 1), 'ls-tree path');
    const match = LS_TREE_META.exec(meta);
    if (!match) throw new Error('Unexpected Git ls-tree entry format');
    const [, gitMode, objectType, oid] = match;
    if (objectType !== 'blob' || (gitMode !== '100644' && gitMode !== '100755')) {
      throw new Error('Source-only bundle forbids symlinks, submodules, and special Git modes');
    }
    if (!oid || !validSha(oid)) throw new Error('Invalid committed tree blob SHA');
    validateSourceOnlyBundlePath(path);
    if (files.length + deletions.length >= MAX_SOURCE_FILES) {
      throw new Error('Source-only bundle file count out of allowed range');
    }
    const { stdout: blob } = await runGitBuffer(repositoryPath, ['cat-file', 'blob', oid]);
    if (blob.length > MAX_SOURCE_BYTES) {
      throw new Error('Source-only bundle file exceeds per-file size limit');
    }
    totalRawBytes += blob.length;
    if (totalRawBytes > SOURCE_BUNDLE_MAX_RAW_BYTES) {
      throw new Error('Source-only bundle exceeds maximum raw byte limit');
    }
    assertAllowedSourceOnlyContent(blob, path);
    files.push({
      path,
      bytes: blob.toString('base64'),
      mode: gitMode === '100755' ? 'executable' : 'file',
    });
  }

  const validated = validateSourceOnlyBundleEntries(files, deletions);
  manifestEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sourceDigest = sha256(
    canonicalCrewPayload({
      repositoryId,
      baseRevision: baseSha,
      files: manifestEntries,
    }),
  );
  return {
    baseSha,
    commitSha,
    treeSha,
    sourceDigest,
    files: validated.sortedFiles,
    deletions: validated.sortedDeletions,
  };
}

/**
 * Verify a received source-only bundle against pinned digests and extract its
 * regular files into a private canonical `targetDir` using `lstat`,
 * `O_NOFOLLOW`, canonical containment, mode checks, and size/count caps.
 * Never writes `.git`, symlinks, or special files.
 */
export async function extractVerifiedSourceBundle(
  targetDir: string,
  bundle: VerificationSourceBundleMaterial,
  expected?: ExpectedSourceBundleBinding,
): Promise<{
  bundleDigest: string;
  sourceTreeManifestDigest: string;
  coordinatorSourceAttestationDigest: string;
  extractedFiles: string[];
}> {
  if (!isAbsolute(targetDir)) {
    throw new Error('Source bundle extraction target must be an absolute path');
  }
  if (expected !== undefined) {
    assertSourceBundleBinding(bundle, expected);
  }
  const { sortedFiles } = validateSourceOnlyBundleEntries(bundle.files, bundle.deletions);
  const actualManifestDigest = computeSourceTreeManifestDigest(bundle.files, bundle.deletions);
  if (actualManifestDigest !== bundle.sourceTreeManifestDigest) {
    throw new Error('Source bundle tree manifest digest mismatch');
  }
  const actualBundleDigest = computeSourceBundleDigest({
    baseSha: bundle.baseSha,
    commitSha: bundle.commitSha,
    treeSha: bundle.treeSha,
    sourceDigest: bundle.sourceDigest,
    files: bundle.files,
    deletions: bundle.deletions,
  });
  if (actualBundleDigest !== bundle.bundleDigest) {
    throw new Error('Source bundle digest mismatch');
  }
  const actualAttestationDigest = computeCoordinatorSourceAttestationDigest({
    transferKey: bundle.transferKey,
    bundleDigest: actualBundleDigest,
    sourceTreeManifestDigest: actualManifestDigest,
    baseSha: bundle.baseSha,
    commitSha: bundle.commitSha,
    treeSha: bundle.treeSha,
    sourceDigest: bundle.sourceDigest,
  });
  if (actualAttestationDigest !== bundle.coordinatorSourceAttestationDigest) {
    throw new Error('Source bundle coordinator attestation digest mismatch');
  }

  await ensurePrivateDirectory(targetDir, targetDir);
  const canonicalRoot = await realpath(targetDir);
  if (canonicalRoot !== targetDir) {
    throw new Error('Source bundle extraction root must be canonical');
  }
  const extractedFiles: string[] = [];
  const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
  try {
    for (const entry of sortedFiles) {
      validateSourceOnlyBundlePath(entry.path);
      const dest = resolve(canonicalRoot, entry.path);
      if (!dest.startsWith(canonicalRoot + '/')) {
        throw new Error('Source bundle path escaped canonical extraction root');
      }
      const parentDir = dirname(dest);
      await ensurePrivateDirectory(parentDir, canonicalRoot);
      const content = Buffer.from(entry.bytes, 'base64');
      const mode = entry.mode === 'executable' ? 0o700 : 0o600;
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;
      const handle = await open(dest, flags, mode);
      try {
        const st = await handle.stat();
        if (!st.isFile()) {
          throw new Error('Source bundle extracted entry must be a regular file');
        }
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      const postStat = await lstat(dest);
      if (postStat.isSymbolicLink() || !postStat.isFile()) {
        throw new Error('Source bundle extracted entry failed regular-file verification');
      }
      // Lock extracted file read-only inside input view.
      await chmod(dest, entry.mode === 'executable' ? 0o555 : 0o444);
      extractedFiles.push(entry.path);
    }
  } catch (error) {
    await rm(canonicalRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return {
    bundleDigest: actualBundleDigest,
    sourceTreeManifestDigest: actualManifestDigest,
    coordinatorSourceAttestationDigest: actualAttestationDigest,
    extractedFiles,
  };
}
