import { spawn } from 'node:child_process';
import { logger } from '../obs/logger';

/**
 * Wakes an idle crew member's agent so it takes a turn the moment its work is
 * available, instead of waiting out its own poll cadence (research D8). The
 * interface isolates the wake mechanism (mirroring {@link Spawner}) so a non-bb
 * deployment can swap it, and so tests never shell out.
 *
 * `wake` MUST NOT reject — waking is best-effort and must never break the
 * protocol call that triggered it.
 */
export interface Waker {
  wake(bbThreadId: string, reason: string, mode?: 'auto' | 'queue'): Promise<void>;
}

/** Does nothing — the default for tests and for runs with no real bb agents. */
export class NoopWaker implements Waker {
  wake(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * By default BB starts an idle thread or steers a live turn. Use queue for
 * independent follow-up work that must outlive the current turn.
 * The message is passed via stdin to avoid shell interpolation.
 */
export class BbCliWaker implements Waker {
  constructor(private readonly bbBin: string = process.env.BB_CLI ?? 'bb') {}

  wake(bbThreadId: string, reason: string, mode: 'auto' | 'queue' = 'auto'): Promise<void> {
    return new Promise<void>((resolvePromise) => {
      // The id comes from our own spawn, but validate defensively: bb thread ids
      // are `thr_…` (alphanumerics/underscore/colon, no dash), so disallowing
      // dashes entirely means the value can never be read as a flag. The `--`
      // separator below is belt-and-suspenders on top of that.
      if (!/^[A-Za-z0-9_:]{1,100}$/.test(bbThreadId)) {
        logger.warn({ bbThreadId }, 'refusing to wake: invalid thread id');
        resolvePromise();
        return;
      }
      const args = ['thread', 'tell', '--mode', mode, '--message-file', '-', '--', bbThreadId];
      const child = spawn(this.bbBin, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      // Swallow EPIPE if the child exits before reading stdin.
      child.stdin.on('error', () => {});
      child.stdin.end(reason);
      child.on('error', (err) => {
        logger.warn({ bbThreadId, err: err.message }, 'wake failed to spawn bb');
        resolvePromise();
      });
      child.on('close', (code) => {
        // Log only the id + exit code — never raw subprocess stderr, which can
        // carry sensitive data into the log sink.
        if (code !== 0) {
          logger.warn({ bbThreadId, code }, 'wake exited non-zero');
        }
        resolvePromise();
      });
    });
  }
}
