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
    return new Promise<SpawnResult>((resolvePromise, reject) => {
      const child = spawn(this.bbBin, ['agent', 'start', '--json'], {
        cwd: repoPath,
        env: {
          ...process.env,
          POSTBOX_URL: this.postboxUrl,
          POSTBOX_ACTOR: request.memberActorId,
          POSTBOX_CREW_RUN: request.crewRunId,
          POSTBOX_ROLE: request.role,
          POSTBOX_GOAL: goal,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', (err) => reject(err));
      child.on('close', () => {
        let bbThreadId: string | null = null;
        try {
          const parsed = JSON.parse(out) as { threadId?: string };
          bbThreadId = parsed.threadId ?? null;
        } catch {
          bbThreadId = null;
        }
        logger.info(
          { role: request.role, memberActorId: request.memberActorId, bbThreadId },
          'spawned crew member',
        );
        resolvePromise({ bbThreadId });
      });
    });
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
