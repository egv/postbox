import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';

type GitGuardCode =
  | 'DIRTY_WORKTREE'
  | 'NO_COMMITS_PRODUCED'
  | 'NO_REWORK_COMMIT'
  | 'INTEGRATION_CONFLICT'
  | 'REVIEWER_MODIFIED_TREE'
  | 'NO_FREE_WORKTREE_SLOT'
  | 'STALE_WORKTREE_SLOT';

export class GitGuardError extends Error {
  constructor(
    readonly code: GitGuardCode,
    message: string,
  ) {
    super(message);
  }
}

export class GitCommandError extends Error {
  constructor(
    command: string,
    readonly exitCode: number | string | null | undefined,
  ) {
    super(`git ${command} failed (${exitCode ?? 'interrupted'})`);
  }
}

export interface GitOptions {
  allow?: number[];
  input?: string;
  indexFile?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  onProgress?: (chunkBytes: number) => void;
  authentication?: GitAuthentication;
}

const MAX_GIT_STDOUT_BYTES = 16 * 1024 * 1024;

export interface GitAuthentication {
  remoteUrl: string;
  token(): Promise<string>;
}

export async function runGitBuffer(cwd: string, args: string[], options: GitOptions = {}) {
  const windows = process.platform === 'win32';
  const path = (process.env.PATH ?? (windows ? '' : '/usr/bin:/bin'))
    .split(delimiter)
    .filter(isAbsolute)
    .join(delimiter);
  const nullFile = windows ? 'NUL' : '/dev/null';
  const auth = options.authentication;
  let authenticationEnvironment: NodeJS.ProcessEnv = {};
  if (auth) {
    const url = new URL(auth.remoteUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('Git credentials require a canonical HTTPS repository URL');
    const token = await auth.token();
    if (!/^[\w-]{1,4096}$/.test(token)) throw new Error('Invalid Git credential');
    authenticationEnvironment = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `http.${url.href}.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      GIT_CONFIG_KEY_1: 'http.followRedirects',
      GIT_CONFIG_VALUE_1: 'false',
    };
  }
  const gitArgs = [
    '-c',
    `core.hooksPath=${nullFile}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    'commit.gpgSign=false',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'user.name=Postbox',
    '-c',
    'user.email=postbox@localhost',
    ...args,
  ];
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: path,
    SystemRoot: process.env.SystemRoot,
    HOME: process.env.HOME,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullFile,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_INDEX_FILE: options.indexFile,
    LC_ALL: 'C',
    ...authenticationEnvironment,
  };
  if (options.idleTimeoutMs === undefined && options.onProgress === undefined) {
    return new Promise<{ stdout: Buffer; code: number }>((resolve, reject) => {
      const child = execFile(
        'git',
        gitArgs,
        {
          cwd,
          encoding: 'buffer',
          maxBuffer: MAX_GIT_STDOUT_BYTES,
          timeout: options.timeoutMs ?? 15_000,
          killSignal: 'SIGKILL',
          windowsHide: true,
          shell: false,
          env: gitEnv,
        },
        (error, stdout) => {
          if (!error) {
            resolve({ stdout, code: 0 });
            return;
          }
          const failure = error as NodeJS.ErrnoException & { signal?: string | null };
          const code = typeof failure.code === 'number' ? failure.code : undefined;
          if (code !== undefined && !failure.signal && options.allow?.includes(code)) {
            resolve({ stdout, code });
            return;
          }
          reject(new GitCommandError(args[0] ?? '', failure.code ?? failure.signal));
        },
      );
      child.stdin?.on('error', () => {
        // The exit callback reports command failure.
      });
      child.stdin?.end(options.input);
    });
  }
  return new Promise<{ stdout: Buffer; code: number }>((resolve, reject) => {
    const child = spawn('git', gitArgs, {
      cwd,
      shell: false,
      detached: !windows,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: gitEnv,
    });
    let settled = false;
    let killReason: string | undefined;
    let wallTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const clearTimers = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const terminateTree = () => {
      if (!windows && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Process group already exited.
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const killChild = (reason: string) => {
      if (settled) return;
      killReason ??= reason;
      terminateTree();
    };
    const armIdleTimer = () => {
      if (settled || options.idleTimeoutMs === undefined || options.idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => killChild('SIGKILL'), options.idleTimeoutMs);
    };
    const wallTimeoutMs = options.timeoutMs ?? 15_000;
    if (wallTimeoutMs > 0) {
      wallTimer = setTimeout(() => killChild('SIGKILL'), wallTimeoutMs);
    }
    armIdleTimer();
    child.stdout.on('data', (chunk: Buffer) => {
      armIdleTimer();
      options.onProgress?.(chunk.length);
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_GIT_STDOUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimers();
          terminateTree();
          reject(new GitCommandError(args[0] ?? '', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'));
        }
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      armIdleTimer();
      options.onProgress?.(chunk.length);
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(new GitCommandError(args[0] ?? '', error.code));
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const stdout = Buffer.concat(stdoutChunks, stdoutBytes);
      if (killReason) {
        reject(new GitCommandError(args[0] ?? '', killReason));
        return;
      }
      if (code === 0 && !signal) {
        resolve({ stdout, code: 0 });
        return;
      }
      if (typeof code === 'number' && !signal && options.allow?.includes(code)) {
        resolve({ stdout, code });
        return;
      }
      reject(new GitCommandError(args[0] ?? '', code ?? signal));
    });
    child.stdin.on('error', () => {
      // The exit status reports command failure.
    });
    child.stdin.end(options.input);
  });
}

export async function runGit(cwd: string, args: string[], options: GitOptions = {}) {
  const { stdout, code } = await runGitBuffer(cwd, args, options);
  return { stdout: stdout.toString('utf8'), code };
}

export function validSha(sha: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha);
}

export async function resolveGitCommit(
  cwd: string,
  revision: string,
  options: Pick<GitOptions, 'timeoutMs'> = {},
): Promise<string> {
  const { stdout } = await runGit(
    cwd,
    ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
    options,
  );
  const sha = stdout.trim();
  if (!validSha(sha)) throw new Error('Git did not resolve a commit SHA');
  return sha;
}

export async function optionalGitRef(cwd: string, ref: string): Promise<string | null> {
  const { stdout, code } = await runGit(
    cwd,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    { allow: [1] },
  );
  if (code === 1) return null;
  const sha = stdout.trim();
  if (!validSha(sha)) throw new Error('Git did not resolve a commit SHA');
  return sha;
}

export async function gitIsAncestor(cwd: string, base: string, head: string): Promise<boolean> {
  if (!validSha(base) || !validSha(head)) throw new Error('Invalid Git commit SHA');
  return (
    (await runGit(cwd, ['merge-base', '--is-ancestor', base, head], { allow: [1] })).code === 0
  );
}

export interface CleanMergeTreeOptions {
  repoPath: string;
  baseRefOrSha: string;
  headRefOrSha: string;
  timeoutMs?: number;
}

export interface CleanMergeTreeResult {
  clean: boolean;
  treeSha?: string;
  conflictingPaths: string[];
}

/** Writes merge objects only, leaving HEAD, refs, the index and working tree unchanged. */
export async function probeCleanMergeTree({
  repoPath,
  baseRefOrSha,
  headRefOrSha,
  timeoutMs,
}: CleanMergeTreeOptions): Promise<CleanMergeTreeResult> {
  const baseSha = await resolveGitCommit(repoPath, baseRefOrSha, { timeoutMs });
  const headSha = await resolveGitCommit(repoPath, headRefOrSha, { timeoutMs });
  const { stdout, code } = await runGit(
    repoPath,
    ['merge-tree', '--write-tree', '--name-only', '-z', baseSha, headSha],
    { allow: [1], timeoutMs },
  );
  const records = stdout.split('\0');
  // Every record is NUL-terminated. Discard only the terminator so truncated
  // paths cannot be mistaken for the blank separator before conflict messages.
  if (records.pop() !== '') throw new Error('Git merge-tree returned incomplete output');
  const [treeSha, ...entries] = records;
  if (!treeSha || !validSha(treeSha)) throw new Error('Git merge-tree did not return a tree SHA');
  if (code === 0) {
    // Without --messages, a clean merge contains only the tree object ID.
    // Reject unexpected records instead of discarding possible conflict data.
    if (entries.length > 0) throw new Error('Git merge-tree returned unexpected clean records');
    return { clean: true, treeSha, conflictingPaths: [] };
  }

  // A blank NUL-delimited record separates unmerged paths from conflict messages.
  const recordsEnd = entries.indexOf('');
  if (recordsEnd < 0) throw new Error('Git merge-tree did not return conflict records');
  return { clean: false, conflictingPaths: [...new Set(entries.slice(0, recordsEnd))] };
}

export interface PeerRef {
  runId: string;
  ref: string;
}

export interface PeerConflict {
  peerRunId: string;
  paths: string[];
}

/**
 * Probes already available peer refs, writing merge objects only. Missing refs
 * (including unpushed peers) are skipped; operational Git failures propagate.
 * Fetching refs and reporting conflicts are the caller's responsibility.
 */
export async function probePeerConflicts(
  repositoryPath: string,
  localSha: string,
  peerRefs: readonly PeerRef[],
): Promise<PeerConflict[]> {
  if (!validSha(localSha)) throw new Error('Invalid Git commit SHA');
  const conflicts: PeerConflict[] = [];
  for (const { runId, ref } of peerRefs) {
    const peerSha = await optionalGitRef(repositoryPath, ref);
    if (!peerSha) continue;
    const merge = await probeCleanMergeTree({
      repoPath: repositoryPath,
      baseRefOrSha: localSha,
      headRefOrSha: peerSha,
    });
    if (!merge.clean) conflicts.push({ peerRunId: runId, paths: merge.conflictingPaths });
  }
  return conflicts;
}

async function dirty(cwd: string): Promise<boolean> {
  const { stdout } = await runGit(cwd, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);
  return stdout.length > 0;
}

export async function verifyWorkerTree(
  cwd: string,
  input: { baseSha: string; previousReviewedSha?: string | null },
): Promise<string> {
  if (await dirty(cwd))
    throw new GitGuardError('DIRTY_WORKTREE', 'Worker worktree has uncommitted changes');
  const head = await resolveGitCommit(cwd, 'HEAD');
  if (head === input.previousReviewedSha)
    throw new GitGuardError(
      'NO_REWORK_COMMIT',
      'Rework must advance the previously reviewed commit',
    );
  if (head === input.baseSha || !(await gitIsAncestor(cwd, input.baseSha, head)))
    throw new GitGuardError(
      'NO_COMMITS_PRODUCED',
      'Worker must commit new changes on the attempt base',
    );
  return head;
}

export async function verifyReviewerTree(cwd: string, reviewedSha: string): Promise<void> {
  if ((await resolveGitCommit(cwd, 'HEAD')) !== reviewedSha || (await dirty(cwd)))
    throw new GitGuardError(
      'REVIEWER_MODIFIED_TREE',
      'Reviewer changed the worktree or its pinned HEAD',
    );
}

export function sanitizeSubtaskMessage(message: string): string {
  return message.replace(
    /\b(?:clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed))(?::)?\s+((?:[\w.-]+\/[\w.-]+)?#[1-9]\d*)\b/gi,
    'Refs $1',
  );
}

// Keep the commit tree, authors and dates intact when changing a message or a
// rewritten parent. A signature on a rewritten object is no longer valid.
export async function sanitizeWorkerCommits(
  cwd: string,
  base: string,
  head: string,
): Promise<string> {
  if (!validSha(base) || !validSha(head)) throw new Error('Invalid Git commit SHA');
  const commits = (
    await runGit(cwd, ['rev-list', '--reverse', '--topo-order', `${base}..${head}`])
  ).stdout
    .trim()
    .split('\n')
    .filter(Boolean);
  const rewritten = new Map<string, string>();
  for (const sha of commits) {
    const { stdout } = await runGit(cwd, ['cat-file', 'commit', sha]);
    const separator = stdout.indexOf('\n\n');
    if (separator < 0) throw new Error('Invalid Git commit object');
    const headers = stdout.slice(0, separator);
    const nextHeaders = headers.replace(/^parent ([0-9a-f]+)$/gm, (line, parent: string) =>
      rewritten.has(parent) ? `parent ${rewritten.get(parent)}` : line,
    );
    const message = stdout.slice(separator + 2);
    const nextMessage = sanitizeSubtaskMessage(message);
    if (nextHeaders === headers && nextMessage === message) continue;
    const unsigned = nextHeaders.replace(/\ngpgsig(?:-sha256)? [^\n]*(?:\n [^\n]*){0,}/g, '');
    const output = await runGit(cwd, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: `${unsigned}\n\n${nextMessage}`,
    });
    rewritten.set(sha, output.stdout.trim());
  }
  const next = rewritten.get(head);
  if (!next) return head;
  await runGit(cwd, [
    'update-ref',
    '-m',
    'sanitize Postbox sub-task closure keywords',
    'HEAD',
    next,
    head,
  ]);
  return next;
}

export type GitIntegrationResult =
  | { kind: 'integrated'; integrationSha: string }
  | { kind: 'integration_conflict'; integrationSha: string; paths: string[] };

export async function integrateReviewedCommit(
  repositoryPath: string,
  integrationBranch: string,
  reviewedSha: string,
): Promise<GitIntegrationResult> {
  if (!validSha(reviewedSha) || !integrationBranch.startsWith('postbox/run-'))
    throw new Error('Invalid Git integration coordinates');
  const ref = `refs/heads/${integrationBranch}`;
  await runGit(repositoryPath, ['check-ref-format', ref]);
  const tip = await resolveGitCommit(repositoryPath, ref);
  const integration = await planReviewedIntegration(repositoryPath, tip, reviewedSha);
  if (integration.kind === 'integrated' && integration.integrationSha !== tip) {
    await runGit(repositoryPath, [
      'update-ref',
      '-m',
      'integrate Postbox task',
      ref,
      integration.integrationSha,
      tip,
    ]);
  }
  return integration;
}

export async function planReviewedIntegration(
  repositoryPath: string,
  tip: string,
  reviewedSha: string,
): Promise<GitIntegrationResult> {
  if (!validSha(tip) || !validSha(reviewedSha))
    throw new Error('Invalid Git integration coordinates');
  if (await gitIsAncestor(repositoryPath, reviewedSha, tip))
    return { kind: 'integrated', integrationSha: tip };

  let integrated = reviewedSha;
  if (!(await gitIsAncestor(repositoryPath, tip, reviewedSha))) {
    const merge = await runGit(
      repositoryPath,
      ['merge-tree', '--write-tree', '--name-only', '-z', tip, reviewedSha],
      { allow: [1] },
    );
    const [tree, ...entries] = merge.stdout.split('\0');
    if (merge.code === 1) {
      const recordsEnd = entries.indexOf('');
      const paths = entries.slice(0, recordsEnd < 0 ? entries.length : recordsEnd);
      return { kind: 'integration_conflict', integrationSha: tip, paths: [...new Set(paths)] };
    }
    if (!tree || !validSha(tree.trim()))
      throw new Error('Git merge-tree did not return a tree SHA');
    integrated = (
      await runGit(repositoryPath, [
        'commit-tree',
        tree.trim(),
        '-p',
        tip,
        '-p',
        reviewedSha,
        '-m',
        'Integrate Postbox task',
      ])
    ).stdout.trim();
  }
  return { kind: 'integrated', integrationSha: integrated };
}

export async function preserveRescueRef(
  cwd: string,
  repositoryPath: string,
  ref: string,
): Promise<string> {
  if (!ref.startsWith('refs/postbox/rescue/')) throw new Error('Invalid rescue ref');
  await runGit(repositoryPath, ['check-ref-format', ref]);
  const head = await resolveGitCommit(cwd, 'HEAD');
  const previous = await optionalGitRef(repositoryPath, ref);
  const isDirty = await dirty(cwd);
  let rescue = head;
  if (isDirty || (previous && !(await gitIsAncestor(repositoryPath, previous, head)))) {
    const directory = await mkdtemp(join(repositoryPath, 'postbox-index-'));
    const indexFile = join(directory, 'index');
    try {
      await runGit(cwd, ['read-tree', head], { indexFile });
      await runGit(cwd, ['add', '--all', '--', '.'], { indexFile });
      const tree = (await runGit(cwd, ['write-tree'], { indexFile })).stdout.trim();
      rescue = (
        await runGit(cwd, [
          'commit-tree',
          tree,
          '-p',
          head,
          ...(previous && previous !== head ? ['-p', previous] : []),
          '-m',
          'Preserve interrupted Postbox task worktree',
        ])
      ).stdout.trim();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  await runGit(repositoryPath, ['update-ref', ref, rescue, previous ?? '0'.repeat(head.length)]);
  return rescue;
}
