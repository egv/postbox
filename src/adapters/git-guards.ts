import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import { findAddedDiffSecret } from '../domain/red-flags';
import { scanTextForSecrets } from '../domain/secret-guard';
import type { SecretGuardOptions } from '../domain/secret-guard';

type GitGuardCode =
  | 'DIRTY_WORKTREE'
  | 'NO_COMMITS_PRODUCED'
  | 'NO_REWORK_COMMIT'
  | 'REVIEWER_MODIFIED_TREE'
  | 'SECRET_LEAK_DETECTED'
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

class GitCommandError extends Error {
  constructor(
    command: string,
    readonly exitCode: number | string | null | undefined,
  ) {
    super(`git ${command} failed (${exitCode ?? 'interrupted'})`);
  }
}

interface GitOptions {
  allow?: number[];
  input?: string;
  indexFile?: string;
  timeoutMs?: number;
  authentication?: GitAuthentication;
}

export interface GitAuthentication {
  remoteUrl: string;
  token(): Promise<string>;
}

const windows = process.platform === 'win32';
const gitNullFile = windows ? 'NUL' : '/dev/null';
const gitTimeoutMs = 15_000;

function gitArgs(args: string[]): string[] {
  return [
    '-c',
    `core.hooksPath=${gitNullFile}`,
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
}

function gitEnvironment(indexFile?: string): NodeJS.ProcessEnv {
  return {
    PATH: (process.env.PATH ?? (windows ? '' : '/usr/bin:/bin'))
      .split(delimiter)
      .filter(isAbsolute)
      .join(delimiter),
    SystemRoot: process.env.SystemRoot,
    HOME: process.env.HOME,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitNullFile,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_INDEX_FILE: indexFile,
    LC_ALL: 'C',
  };
}

export async function runGit(cwd: string, args: string[], options: GitOptions = {}) {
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
  return new Promise<{ stdout: string; code: number }>((resolve, reject) => {
    const child = execFile(
      'git',
      gitArgs(args),
      {
        cwd,
        shell: false,
        timeout: options.timeoutMs ?? gitTimeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...gitEnvironment(options.indexFile),
          ...authenticationEnvironment,
        },
      },
      (error, stdout) => {
        if (!error) {
          resolve({ stdout, code: 0 });
          return;
        }
        if (typeof error.code === 'number' && options.allow?.includes(error.code)) {
          resolve({ stdout, code: error.code });
          return;
        }
        reject(new GitCommandError(args[0] ?? '', error.code ?? error.signal));
      },
    );
    child.stdin?.on('error', () => {
      // The exit status reports command failure.
    });
    child.stdin?.end(options.input);
  });
}

export function validSha(sha: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha);
}

export async function resolveGitCommit(cwd: string, revision: string): Promise<string> {
  const { stdout } = await runGit(cwd, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${revision}^{commit}`,
  ]);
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

async function newCommits(cwd: string, base: string, head: string): Promise<string[]> {
  if (!validSha(base) || !validSha(head)) throw new Error('Invalid Git commit SHA');
  return (await runGit(cwd, ['rev-list', '--reverse', '--topo-order', `${base}..${head}`])).stdout
    .trim()
    .split('\n')
    .filter(Boolean);
}

async function readCommit(cwd: string, sha: string) {
  const { stdout } = await runGit(cwd, ['cat-file', 'commit', sha]);
  const separator = stdout.indexOf('\n\n');
  if (separator < 0) throw new Error('Invalid Git commit object');
  return { headers: stdout.slice(0, separator), message: stdout.slice(separator + 2) };
}

async function* gitOutputLines(stdout: Readable): AsyncGenerator<string> {
  // Git terminates patch lines with LF. Preserve any CR inside a tracked line.
  const pending: string[] = [];
  for await (const chunk of stdout.setEncoding('utf8')) {
    const text = String(chunk);
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      const line = text.slice(start, end);
      if (pending.length) {
        pending.push(line);
        yield pending.join('');
        pending.length = 0;
      } else {
        yield line;
      }
      start = end + 1;
    }
    if (start < text.length) pending.push(text.slice(start));
  }
  if (pending.length) yield pending.join('');
}

async function findCommitDiffSecret(cwd: string, sha: string, options?: SecretGuardOptions) {
  const child = spawn(
    'git',
    gitArgs([
      'show',
      '--format=',
      '--no-notes',
      '--no-show-signature',
      '--first-parent',
      '--diff-merges=first-parent',
      '--root',
      '--unified=0',
      '--no-ext-diff',
      '--no-textconv',
      '--text',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      sha,
      '--',
    ]),
    {
      cwd,
      shell: false,
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: gitTimeoutMs,
      killSignal: 'SIGKILL',
    },
  );
  const closed = new Promise<number | string | null>((resolve) => {
    let spawnError: string | undefined;
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error.code ?? 'spawn error';
    });
    child.once('close', (code, signal) => resolve(spawnError ?? code ?? signal));
  });
  try {
    const detection = await findAddedDiffSecret(gitOutputLines(child.stdout), options);
    if (detection) return detection;
    const status = await closed;
    if (status !== 0) throw new GitCommandError('show', status);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

export async function verifyNoSecretLeaks(
  cwd: string,
  base: string,
  head: string,
  options?: SecretGuardOptions,
): Promise<void> {
  for (const sha of await newCommits(cwd, base, head)) {
    const { message } = await readCommit(cwd, sha);
    const [messageSecret] = scanTextForSecrets(message, options);
    if (messageSecret)
      throw new GitGuardError(
        'SECRET_LEAK_DETECTED',
        `Secret detected in commit message ${sha}:${messageSecret.line} (${messageSecret.ruleId}, ${messageSecret.maskedPreview})`,
      );

    // Scan each newly reachable commit so a later deletion does not hide a leak in history.
    const diffSecret = await findCommitDiffSecret(cwd, sha, options);
    if (diffSecret)
      throw new GitGuardError(
        'SECRET_LEAK_DETECTED',
        `Secret detected at ${diffSecret.filePath}:${diffSecret.line} in commit ${sha} (${diffSecret.ruleId}, ${diffSecret.maskedPreview})`,
      );
  }
}

export async function verifyWorkerTree(
  cwd: string,
  input: SecretGuardOptions & { baseSha: string; previousReviewedSha?: string | null },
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
  await verifyNoSecretLeaks(cwd, input.baseSha, head, input);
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
  const rewritten = new Map<string, string>();
  for (const sha of await newCommits(cwd, base, head)) {
    const { headers, message } = await readCommit(cwd, sha);
    const nextHeaders = headers.replace(/^parent ([0-9a-f]+)$/gm, (line, parent: string) =>
      rewritten.has(parent) ? `parent ${rewritten.get(parent)}` : line,
    );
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
): Promise<void> {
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
}
