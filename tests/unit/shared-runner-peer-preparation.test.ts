import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SharedRunner, type RunnerConfiguration } from '../../src/adapters/shared-runner';
import type { PoolPeerPreparationRequirement } from '../../src/contracts/runner-pool';
import type { WorktreeSlotPool } from '../../src/adapters/worktree-slots';

type Job = Parameters<SharedRunner['startExecution']>[0];
interface Internals {
  session: { sessionId: string; generation: number; roles: string[] };
  pool: WorktreeSlotPool;
  call: SharedRunner['call'];
  claim: SharedRunner['claim'];
  prepareTurnkeyRun: SharedRunner['prepareTurnkeyRun'];
  peerClaimPreparations: Map<string, { settled: boolean; ready: boolean }>;
}
const roots: string[] = [];
const runners: SharedRunner[] = [];
const baseSha = 'a'.repeat(40);
const peerSha = 'b'.repeat(40);
const mergedSha = 'c'.repeat(40);

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'postbox-runner-peer-')));
  roots.push(root);
  const profile = {
    role: 'worker' as const,
    provider: 'codex',
    transport: 'cli' as const,
    executable: process.execPath,
    args: [],
    allowedEnvKeys: [],
  };
  const config: RunnerConfiguration = {
    coordinatorUrl: 'https://coordinator.invalid',
    credentialFile: join(root, 'credential'),
    scopeId: 'scope',
    hostId: 'host',
    agentId: 'agent',
    maxConcurrent: 1,
    capabilities: [],
    artifactOrigins: [],
    workspaces: [{ id: 'workspace', root, repositoryId: '20', isolation: 'isolated' }],
    profiles: [profile],
  };
  const runner = new SharedRunner(config, {
    turnkey: {
      postboxHome: join(root, 'pool'),
      repoScope: 'owner/repo',
      remoteUrl: join(root, 'remote.git'),
      publishArtifacts: vi.fn(),
      driver: {
        id: 'codex',
        detect: async () => process.execPath,
        executeTurn: vi.fn(),
        classifyQuotaError: () => null,
      },
    },
  });
  runners.push(runner);
  const internal = runner as unknown as Internals;
  const transportCall = internal.call.bind(internal);
  internal.session = { sessionId: 'session', generation: 1, roles: ['worker'] };
  const invitation: Job['invitation'] = {
    messageId: 'invitation',
    correlationId: 'correlation',
    scopeId: config.scopeId,
    runId: 'downstream',
    taskId: 'dependent',
    attempt: 0,
    kind: 'work_available',
  };
  const events: string[] = [];
  const requirement: PoolPeerPreparationRequirement = {
    depId: 'dependency',
    upstreamRunId: 'upstream',
    dependentTaskId: invitation.taskId,
    satisfiedSha: peerSha,
    expectedIntegrationSha: baseSha,
    state: 'required',
  };
  const state = () => ({
    run: {
      baseBranch: 'main',
      baseSha,
      integrationBranch: 'postbox/run-downstream',
      integrationSha: requirement.state === 'confirmed' ? mergedSha : baseSha,
    },
    preparationRequirements: [{ ...requirement }],
    previousReviewedSha: null,
    previousEvidence: null,
  });
  vi.spyOn(internal, 'prepareTurnkeyRun').mockImplementation(async () => {
    events.push('prepare_run');
    return {
      ...state().run,
      crewRunId: invitation.runId,
      tenantId: config.scopeId,
      updatedAt: new Date().toISOString(),
    };
  });
  const prepare = vi.spyOn(internal.pool, 'preparePeerIntegration').mockImplementation(async () => {
    events.push('integrate');
    return { kind: 'integrated', integrationSha: mergedSha };
  });
  // Publication must be a preparation operation, without a fabricated worker/review result.
  const publish = vi
    .spyOn(internal.pool, 'publishPeerIntegration')
    .mockImplementation(async (_input, authorize) => {
      events.push('publish');
      await authorize();
    });
  const call = vi.spyOn(internal, 'call').mockImplementation(async (operation, input) => {
    if (operation === 'git_state') {
      events.push(String(input.action));
      if (input.action === 'prepare_peer') requirement.state = 'prepared';
      if (input.action === 'confirm_peer') {
        requirement.state = 'confirmed';
        requirement.integratedSha = String(input.integratedSha);
      }
      if (input.action === 'conflict_peer') {
        requirement.state = 'conflict';
        requirement.conflictingPaths = input.conflictingPaths as string[];
      }
      return state();
    }
    if (operation === 'claim') {
      events.push('claim');
      throw new Error('claim boundary');
    }
    throw new Error(`unexpected operation: ${operation}`);
  });
  return {
    config,
    runner,
    internal,
    profile,
    invitation,
    events,
    requirement,
    call,
    prepare,
    publish,
    state,
    transportCall,
    claim: async (...args: Parameters<SharedRunner['claim']>) => {
      const previous = internal.peerClaimPreparations.get(args[0].messageId);
      let result = await internal.claim(...args);
      if (previous?.settled && !previous.ready) result = await internal.claim(...args);
      await runner.settle();
      return internal.peerClaimPreparations.get(args[0].messageId)?.ready
        ? internal.claim(...args)
        : result;
    },
  };
}

afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.stop()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('discovers and prepares peer history, publishes and confirms it before calling claim', async () => {
  const f = await fixture();
  await expect(f.internal.claim(f.invitation, f.profile)).resolves.toBe('pending');
  await f.runner.settle();
  expect(f.requirement.state).toBe('confirmed');
  expect(f.call.mock.calls.some(([operation]) => operation === 'claim')).toBe(false);
  await expect(f.internal.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  expect(f.events).toEqual([
    'get',
    'prepare_run',
    'prepare_peer',
    'integrate',
    'publish',
    'get',
    'confirm_peer',
    'get',
    'claim',
  ]);
  expect(f.call).toHaveBeenCalledWith(
    'git_state',
    expect.objectContaining({
      action: 'get',
      runId: 'downstream',
      taskId: 'dependent',
    }),
  );
  expect(f.prepare).toHaveBeenCalledWith({
    tenantId: 'scope',
    runId: 'downstream',
    satisfiedSha: peerSha,
    expectedIntegrationSha: baseSha,
    stageOnly: true,
  });
});

it('claims non-pool work on the first attempt without peer preparation', async () => {
  const f = await fixture();
  const runner = new SharedRunner(f.config);
  runners.push(runner);
  const internal = runner as unknown as Internals;
  internal.session = f.internal.session;
  const prepare = vi.spyOn(internal, 'prepareTurnkeyRun');
  const call = vi.spyOn(internal, 'call').mockRejectedValue(new Error('claim boundary'));

  await expect(internal.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');

  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith(
    'claim',
    expect.objectContaining({
      kind: 'work',
      runId: f.invitation.runId,
      taskId: f.invitation.taskId,
    }),
  );
  expect(prepare).not.toHaveBeenCalled();
  expect(internal.peerClaimPreparations.size).toBe(0);
});

it.each(['prepare_peer', 'confirm_peer'] as const)(
  'retries an uncertain %s acknowledgment with the same binding and integration',
  async (action) => {
    const f = await fixture();
    const call = f.call.getMockImplementation()!;
    let interrupted = false;
    f.call.mockImplementation(async (operation, input) => {
      if (operation === 'git_state' && input.action === action && !interrupted) {
        interrupted = true;
        throw new Error('acknowledgment unavailable');
      }
      return call(operation, input);
    });
    await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
    expect(f.events).not.toContain('claim');
    await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
    const requests = f.call.mock.calls.filter(
      ([operation, input]) => operation === 'git_state' && input.action === action,
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.publish).toHaveBeenCalledTimes(1);
  },
);

it.each(['prepare_peer', 'confirm_peer'] as const)(
  'recovers a lost %s acknowledgment after the coordinator accepted it',
  async (action) => {
    const f = await fixture();
    const call = f.call.getMockImplementation()!;
    let interrupted = false;
    f.call.mockImplementation(async (operation, input) => {
      const result = await call(operation, input);
      if (operation === 'git_state' && input.action === action && !interrupted) {
        interrupted = true;
        throw new Error('accepted acknowledgment lost');
      }
      return result;
    });
    await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
    expect(f.events).not.toContain('claim');
    await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.publish).toHaveBeenCalledTimes(1);
    expect(f.requirement.state).toBe('confirmed');
  },
);

it('retries publication with the same integration and waits for confirmation before claiming', async () => {
  const f = await fixture();
  f.publish.mockRejectedValueOnce(new Error('push acknowledgment lost'));
  await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
  expect(f.events).not.toContain('claim');
  expect(f.events).not.toContain('confirm_peer');
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  expect(f.prepare).toHaveBeenCalledTimes(2);
  expect(f.prepare.mock.calls[0]).toEqual(f.prepare.mock.calls[1]);
  expect(f.publish).toHaveBeenCalledTimes(2);
  expect(f.publish.mock.calls[0]![0]).toEqual(f.publish.mock.calls[1]![0]);
});

it('reobserves an advanced local integration when publication failed before confirmation', async () => {
  const f = await fixture();
  const advancedSha = 'd'.repeat(40);
  f.publish.mockRejectedValueOnce(new Error('local branch advanced'));
  f.prepare.mockResolvedValueOnce({ kind: 'integrated', integrationSha: mergedSha });
  f.prepare.mockResolvedValueOnce({ kind: 'integrated', integrationSha: advancedSha });
  await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
  expect(f.events).not.toContain('confirm_peer');
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  expect(f.publish.mock.calls[1]![0].integratedSha).toBe(advancedSha);
  expect(f.call).toHaveBeenCalledWith(
    'git_state',
    expect.objectContaining({
      action: 'confirm_peer',
      integratedSha: advancedSha,
      expectedIntegrationSha: baseSha,
    }),
  );
});

it.each([false, true])(
  'retries conflict reporting after a lost acknowledgment (accepted=%s)',
  async (accepted) => {
    const f = await fixture();
    f.prepare.mockResolvedValue({
      kind: 'integration_conflict',
      integrationSha: baseSha,
      paths: ['shared.txt'],
    });
    const call = f.call.getMockImplementation()!;
    let interrupted = false;
    f.call.mockImplementation(async (operation, input) => {
      if (operation === 'git_state' && input.action === 'conflict_peer' && !interrupted) {
        interrupted = true;
        if (accepted) await call(operation, input);
        throw new Error('conflict acknowledgment unavailable');
      }
      return call(operation, input);
    });
    await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
    await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
    expect(f.requirement.state).toBe('conflict');
    expect(f.events).not.toContain('claim');
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.prepare).toHaveBeenCalledTimes(1);
    const requests = f.call.mock.calls.filter(([, input]) => input.action === 'conflict_peer');
    expect(requests).toHaveLength(accepted ? 1 : 2);
    if (!accepted) expect(requests[0]).toEqual(requests[1]);
  },
);

it.each(['get', 'prepare_run', 'prepare_peer', 'integrate', 'publish', 'confirm_peer'] as const)(
  'blocks claiming while %s is still in flight',
  async (phase) => {
    const f = await fixture();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = async () => {
      entered();
      await blocked;
    };
    const call = f.call.getMockImplementation()!;
    f.call.mockImplementation(async (operation, input) => {
      if (operation === 'git_state' && input.action === phase) await wait();
      return call(operation, input);
    });
    const prepareRun = vi.mocked(f.internal.prepareTurnkeyRun);
    const prepareRunImplementation = prepareRun.getMockImplementation()!;
    prepareRun.mockImplementation(async (...args) => {
      if (phase === 'prepare_run') await wait();
      return prepareRunImplementation(...args);
    });
    const prepare = f.prepare.getMockImplementation()!;
    f.prepare.mockImplementation(async (...args) => {
      if (phase === 'integrate') await wait();
      return prepare(...args);
    });
    const publish = f.publish.getMockImplementation()!;
    f.publish.mockImplementation(async (...args) => {
      if (phase === 'publish') await wait();
      return publish(...args);
    });
    const claimed = expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
    try {
      await waiting;
      await expect(f.internal.claim(f.invitation, f.profile)).resolves.toBe('pending');
      expect(f.events).not.toContain('claim');
    } finally {
      release();
    }
    await claimed;
  },
);

it('rejects changed preparation authority before publishing or claiming', async () => {
  const f = await fixture();
  f.prepare.mockImplementation(async () => {
    f.requirement.satisfiedSha = 'd'.repeat(40);
    return { kind: 'integrated', integrationSha: mergedSha };
  });
  await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
  expect(f.events).not.toContain('confirm_peer');
  expect(f.events).not.toContain('claim');
});

it('uses fresh task-scoped discovery after transitions return unrelated run requirements', async () => {
  const f = await fixture();
  const call = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (operation, input) => {
    const result = await call(operation, input);
    if (operation === 'git_state' && input.action !== 'get') {
      return {
        ...result,
        preparationRequirements: [
          ...f.state().preparationRequirements,
          {
            ...f.requirement,
            depId: 'unrelated',
            dependentTaskId: 'other-task',
            state: 'required',
          },
        ],
      };
    }
    return result;
  });
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  expect(f.prepare).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls.filter(([, input]) => input.depId === 'unrelated')).toEqual([]);
});

it('rebinds each peer to the integration confirmed for the preceding dependency', async () => {
  const f = await fixture();
  const secondSha = 'd'.repeat(40);
  const finalSha = 'e'.repeat(40);
  const requirements = [
    f.requirement,
    {
      ...f.requirement,
      depId: 'second-peer',
      satisfiedSha: secondSha,
    },
  ];
  let integrationSha = baseSha;
  f.prepare.mockResolvedValueOnce({ kind: 'integrated', integrationSha: mergedSha });
  f.prepare.mockResolvedValueOnce({ kind: 'integrated', integrationSha: finalSha });
  const call = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (operation, input) => {
    if (operation !== 'git_state') return call(operation, input);
    const requirement = requirements.find((entry) => entry.depId === input.depId);
    if (input.action === 'prepare_peer') requirement!.state = 'prepared';
    if (input.action === 'confirm_peer') {
      requirement!.state = 'confirmed';
      requirement!.integratedSha = String(input.integratedSha);
      integrationSha = String(input.integratedSha);
      for (const entry of requirements)
        if (entry.state === 'required') entry.expectedIntegrationSha = integrationSha;
    }
    return {
      ...f.state(),
      run: { ...f.state().run, integrationSha },
      preparationRequirements: structuredClone(requirements),
    };
  });
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  expect(f.prepare.mock.calls).toEqual([
    [
      {
        tenantId: 'scope',
        runId: 'downstream',
        satisfiedSha: peerSha,
        expectedIntegrationSha: baseSha,
        stageOnly: true,
      },
    ],
    [
      {
        tenantId: 'scope',
        runId: 'downstream',
        satisfiedSha: secondSha,
        expectedIntegrationSha: mergedSha,
        stageOnly: true,
      },
    ],
  ]);
  expect(requirements.every((entry) => entry.state === 'confirmed')).toBe(true);
});

it('replays an uncertain claim identity before enforcing changed requirements at execution', async () => {
  const f = await fixture();
  f.requirement.state = 'confirmed';
  f.requirement.integratedSha = mergedSha;
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  f.requirement.state = 'required';
  f.requirement.satisfiedSha = 'd'.repeat(40);
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  const requests = f.call.mock.calls.filter(([operation]) => operation === 'claim');
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect(f.prepare).not.toHaveBeenCalled();
});

it('resumes preparation after an uncertain claim is authoritatively dependency-blocked', async () => {
  const f = await fixture();
  f.requirement.state = 'confirmed';
  f.requirement.integratedSha = mergedSha;
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  f.requirement.state = 'required';
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      JSON.stringify({
        code: 'DEPENDENCY_BLOCKED',
        message: 'confirmed peer preparation required',
        correlationId: 'correlation',
      }),
      { status: 409 },
    ),
  );
  const call = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (operation, input) =>
    operation === 'claim' ? f.transportCall(operation, input, 1) : call(operation, input),
  );
  await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
  expect(f.prepare).not.toHaveBeenCalled();
  f.call.mockImplementation(call);
  await expect(f.claim(f.invitation, f.profile)).rejects.toThrow('claim boundary');
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.requirement.state).toBe('confirmed');
  const requests = f.call.mock.calls.filter(([operation]) => operation === 'claim');
  expect(requests).toHaveLength(3);
  expect(requests[0]).toEqual(requests[1]);
  expect(requests[1]).toEqual(requests[2]);
});

it('allows coordinator replanning for a recorded conflict while the dependent worker stays blocked', async () => {
  const f = await fixture();
  f.requirement.state = 'conflict';
  f.requirement.conflictingPaths = ['shared.txt'];
  await expect(f.claim(f.invitation, f.profile)).resolves.toBe('pending');
  expect(f.events).not.toContain('claim');
  const coordination = {
    messageId: 'coordination',
    correlationId: 'correlation',
    scopeId: 'scope',
    runId: 'downstream',
    kind: 'coordination_request',
    summary: 'Replan the peer conflict',
    createdAt: '2026-12-24T00:00:00.000Z',
    pactId: 'pact-1',
    pactRound: 1 as const,
  };
  await expect(f.claim(coordination, { ...f.profile, role: 'planner' })).rejects.toThrow(
    'claim boundary',
  );
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.publish).not.toHaveBeenCalled();
  expect(f.call).toHaveBeenCalledWith('claim', expect.objectContaining({ kind: 'coordination' }));
});
