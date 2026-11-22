import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const fake = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock('node:child_process', () => ({ spawn: () => fake.child }));
import { BbCliSpawner } from '../../src/services/spawner';

function launch(pid: number | undefined = 123) {
  const child = Object.assign(new EventEmitter(), {
    pid: pid as number | undefined,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  fake.child = child;
  const promise = new BbCliSpawner('synthetic-no-exec').spawn({
    crewRunId: 'run',
    tenantId: 'default',
    role: 'planner',
    memberActorId: 'member',
    brief: 'synthetic',
    workingContext: { repoPath: '/tmp', isolation: 'shared' },
    promptTemplate: 'synthetic',
  });
  return { child, promise };
}

describe('CLI launch certainty for recovery', () => {
  it('does not settle on stdin error before close, then reports uncertainty', async () => {
    const { child, promise } = launch();
    let settled = false;
    const observed = promise.catch((error) => {
      settled = true;
      return error as { dispatch?: string };
    });
    child.stdin.emit('error', new Error('synthetic EPIPE'));
    await Promise.resolve();
    expect(settled).toBe(false);
    child.emit('close', 0);
    expect(await observed).toMatchObject({ dispatch: 'unknown' });
  });

  it('classifies successful exit with a lost/unparseable receipt as unknown', async () => {
    const { child, promise } = launch();
    child.stdout.emit('data', Buffer.from('not-a-thread-receipt'));
    child.emit('close', 0);
    await expect(promise).rejects.toMatchObject({ dispatch: 'unknown' });
  });

  it('proves no dispatch only for an OS error before a pid exists', async () => {
    const { child, promise } = launch();
    child.pid = undefined;
    child.emit(
      'error',
      Object.assign(new Error('synthetic missing executable'), { code: 'ENOENT' }),
    );
    await expect(promise).rejects.toMatchObject({ dispatch: 'not_started' });
  });

  it.each([{}, 123, '--flag'])(
    'rejects malformed thread identity %j as an unknown launch',
    async (id) => {
      const { child, promise } = launch();
      child.stdout.emit('data', Buffer.from(JSON.stringify({ id })));
      child.emit('close', 0);
      await expect(promise).rejects.toMatchObject({ dispatch: 'unknown' });
    },
  );
});
