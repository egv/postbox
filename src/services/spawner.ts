import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import type { CrewRole, CrewWorkingContext } from '../domain/types';
import { PostboxError } from '../domain/errors';
import { logger } from '../obs/logger';

export interface SpawnRequest {
  crewRunId: string;
  tenantId: string;
  role: CrewRole;
  memberActorId: string;
  brief: string;
  workingContext: CrewWorkingContext;
  model?: string | undefined;
}

export interface SpawnResult {
  bbThreadId: string | null;
}

/** Launches a crew member as a real bb agent. The interface isolates the launch
 *  mechanism so it can evolve without touching orchestration logic (research D8). */
export interface Spawner {
  spawn(request: SpawnRequest): Promise<SpawnResult>;
}

/**
 * Spawns a bb agent via the bb CLI. The exact subcommand/flags to start a
 * non-interactive agent with an injected goal is pinned against `bb guide`; the
 * role prompt and Postbox coordinates are passed via env so the agent can join
 * the bus as `memberActorId`.
 */
export class BbCliSpawner implements Spawner {
  constructor(
    private readonly bbBin: string = process.env.BB_CLI ?? 'bb',
    private readonly postboxUrl: string = process.env.POSTBOX_URL ?? 'http://localhost:7000',
  ) {}

  spawn(request: SpawnRequest): Promise<SpawnResult> {
    const goal = buildRolePrompt(request);
    const repoPath = canonicalizeRepoPath(request.workingContext.repoPath);
    // Isolation: shared → run in the repo as an unmanaged workspace; worktree →
    // a fresh git worktree environment off the base branch (research D9).
    const envArgs =
      request.workingContext.isolation === 'worktree'
        ? [
            '--new-environment',
            'worktree',
            '--base-branch',
            request.workingContext.baseBranch ?? 'main',
          ]
        : ['--environment', repoPath];
    const modelArgs = request.model ? ['--model', request.model] : [];
    const args = [
      'thread',
      'spawn',
      '--json',
      '--parent-self',
      '--title',
      `postbox ${request.role} ${request.crewRunId}`,
      '--prompt-file',
      '-',
      ...envArgs,
      ...modelArgs,
    ];
    return new Promise<SpawnResult>((resolvePromise, reject) => {
      const child = spawn(this.bbBin, args, {
        cwd: repoPath,
        env: {
          ...process.env,
          POSTBOX_URL: this.postboxUrl,
          POSTBOX_ACTOR: request.memberActorId,
          POSTBOX_CREW_RUN: request.crewRunId,
          POSTBOX_ROLE: request.role,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // Pass the role goal as the thread's initial prompt via stdin (avoids
      // shell interpolation of the prompt text).
      child.stdin.end(goal);
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', (err) => reject(err));
      child.on('close', () => {
        logger.info(
          {
            role: request.role,
            memberActorId: request.memberActorId,
            bbThreadId: parseThreadId(out),
          },
          'spawned crew member',
        );
        resolvePromise({ bbThreadId: parseThreadId(out) });
      });
    });
  }
}

/** Extract the new thread id from `bb thread spawn --json` output, tolerating
 *  minor shape differences across bb versions. */
function parseThreadId(out: string): string | null {
  try {
    const parsed = JSON.parse(out) as {
      id?: string;
      threadId?: string;
      thread?: { id?: string };
    };
    return parsed.id ?? parsed.threadId ?? parsed.thread?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Canonicalize an operator-supplied repo path before using it as a child cwd.
 * Rejects null bytes and relative paths. A full base-directory allowlist is
 * applied in the security-hardening pass (tasks T071) and is config-driven.
 */
function canonicalizeRepoPath(repoPath: string): string {
  if (repoPath.includes('\0')) {
    throw new PostboxError('INVALID_BODY', 'repoPath contains a null byte');
  }
  if (!isAbsolute(repoPath)) {
    throw new PostboxError('INVALID_BODY', 'repoPath must be an absolute path');
  }
  return resolve(repoPath);
}

function buildRolePrompt(request: SpawnRequest): string {
  return `You are the ${request.role} for crew run ${request.crewRunId}. Brief: ${request.brief}. Coordinate via Postbox as actor ${request.memberActorId}.`;
}

/** Records spawn requests and never launches a process (tests drive the agents). */
export class FakeSpawner implements Spawner {
  readonly requests: SpawnRequest[] = [];
  private counter = 0;

  spawn(request: SpawnRequest): Promise<SpawnResult> {
    this.requests.push(request);
    this.counter += 1;
    return Promise.resolve({ bbThreadId: `fake-thread-${this.counter}` });
  }
}
