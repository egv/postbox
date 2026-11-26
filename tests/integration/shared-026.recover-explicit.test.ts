import { afterEach, describe, expect, it } from 'vitest';
import {
  coordinationHarness,
  renewal,
  type CoordinationHarness,
  type Assignment,
} from '../helpers/shared-026.coordination';
import { tokens, envelope, hash, tenant } from '../helpers/shared-026';
let h: CoordinationHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s explicit recovery fences', (kind) => {
  it('requires operator stop/isolation proof, fences old tokens, and pins distinct replacement workspace', async () => {
    h = await coordinationHarness(kind);
    const assignment = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(assignment.token).toHaveLength(43);
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    const input = {
      ...envelope('recover'),
      runId: h.runId,
      expectedRevision: status.revision,
      assignmentId: assignment.assignmentId,
      expectedLeaseRevision: 0,
      proofKind: 'isolated_workspace',
      replacementWorkspaceId: 'workspace-b',
      proofEvidenceDigest: hash('operator checked distinct granted isolated workspace'),
      note: 'Isolate old process; retain quarantine',
    };
    expect((await h.request('recover', input, tokens.contributor)).status).toBe(403);
    expect(
      (await h.request('recover', { ...input, replacementWorkspaceId: assignment.workspaceId }))
        .status,
    ).toBe(403);
    expect((await h.request('recover', input)).status).toBe(200);
    expect(h.store.getTask(tenant, h.ids.a)?.attempt).toBe(1);
    expect(
      (await h.request('lease_renew', renewal(assignment, 'late'), tokens.contributor)).body.code,
    ).toBe('STALE_ASSIGNMENT');
    const invitation = (await h.inbox('b', 'worker')).find((i) => i.taskId === h!.ids.a)!;
    const next = await h.claim('b', invitation, 'replacement');
    expect(next.status).toBe(200);
    expect(next.body.workspaceId).toBe('workspace-b');
  });
  it('serializes renewal revision against recovery and cannot release capacity from timeout alone', async () => {
    h = await coordinationHarness(kind);
    const assignment = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(assignment.token).toHaveLength(43);
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    const renew = await h.request('lease_renew', renewal(assignment, 'renew'), tokens.contributor);
    expect(renew.status).toBe(200);
    const input = {
      ...envelope('recovery'),
      runId: h.runId,
      expectedRevision: status.revision,
      assignmentId: assignment.assignmentId,
      expectedLeaseRevision: 0,
      proofKind: 'verified_stop',
      proofEvidenceDigest: hash('verified named process exit'),
      note: 'Authorized operator verified cessation',
    };
    expect((await h.request('recover', input)).body.code).toBe('STALE_REVISION');
    const current = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(
      (
        await h.request('recover', {
          ...input,
          requestId: 'current-recovery',
          expectedRevision: current.revision,
          expectedLeaseRevision: 1,
        })
      ).status,
    ).toBe(200);
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s recovery ownership and retained source',
  (kind) => {
    it('offers the replacement only to its granted pool and does not pin subsequent independent review to the worker workspace', async () => {
      h = await coordinationHarness(kind);
      const old = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      expect(
        (
          await h.request('recover', {
            ...envelope('recover'),
            runId: h.runId,
            expectedRevision: status.revision,
            assignmentId: old.assignmentId,
            expectedLeaseRevision: 0,
            proofKind: 'isolated_workspace',
            replacementWorkspaceId: 'workspace-b',
            proofEvidenceDigest: hash('operator verified isolated workspace'),
            note: 'Keep old root quarantined',
          })
        ).status,
      ).toBe(200);
      expect((await h.inbox('a', 'worker')).filter((i) => i.taskId === h!.ids.a)).toEqual([]);
      const work = (
        await h.claim(
          'b',
          (await h.inbox('b', 'worker')).find((i) => i.taskId === h!.ids.a)!,
          'replacement',
        )
      ).body as unknown as Assignment;
      expect((await h.request('outcome', await h.outcomeInput(work), tokens.other)).status).toBe(
        200,
      );
      const invitation = (await h.inbox('a', 'reviewer')).find((i) => i.taskId === h!.ids.a)!;
      const review = await h.claim('a', invitation, 'independent-review');
      expect(review.status).toBe(200);
      expect(review.body.workspaceId).not.toBe('workspace-b');
    });
    it('rejects planning replacement workspaces from pools without designated planner authority', async () => {
      h = await coordinationHarness(kind, true);
      const planning = (await h.claim('a', (await h.inbox('a', 'planner'))[0]!))
        .body as unknown as Assignment;
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      expect(
        (
          await h.request('recover', {
            ...envelope('bad-planning-recovery'),
            runId: h.runId,
            expectedRevision: status.revision,
            assignmentId: planning.assignmentId,
            expectedLeaseRevision: 0,
            proofKind: 'isolated_workspace',
            replacementWorkspaceId: 'workspace-b',
            proofEvidenceDigest: hash('invalid role workspace'),
            note: 'Must not delegate planner authority',
          })
        ).status,
      ).toBe(403);
    });
  },
);

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
describe.each(['memory', 'sqlite'] as const)('%s authenticated recovery evidence', (kind) => {
  it('recovers a timed-out reviewer after an actual fake child exit, retaining producer source and history', async () => {
    h = await coordinationHarness(kind);
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const outcome = await h.outcomeInput(work);
    await h.request('outcome', outcome, tokens.contributor);
    const invite = (await h.inbox('b', 'reviewer'))[0]!;
    const oldClaim = h.claimInput('b', invite, 'old-review');
    const old = (await h.request('claim', oldClaim, tokens.other)).body as unknown as Assignment;
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdout.write(process.env.POSTBOX_PROCESS_INSTANCE_ID); process.exit(0)'],
      {
        cwd: h.root,
        env: { POSTBOX_PROCESS_INSTANCE_ID: old.processInstanceId },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    child.stdout.on('data', (bytes) => {
      output += String(bytes);
    });
    const [code, signal] = await once(child, 'exit');
    expect(code).toBe(0);
    expect(signal).toBe(null);
    expect(output).toBe(old.processInstanceId);
    const proof = JSON.stringify({
      processInstanceId: old.processInstanceId,
      pid: child.pid,
      code,
      signal,
      output,
    });
    await writeFile(join(h.root, 'actual-child-exit.json'), proof);
    h.clock.advanceMs(30_000);
    await h.request(
      'heartbeat',
      {
        ...envelope('alive-review-host'),
        scopeId: 'scope',
        sessionId: h.b.sessionId,
        generation: 0,
        activity: 'host alive; child exited',
      },
      tokens.other,
    );
    h.clock.advanceMs(31_000);
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(status.leases).toContainEqual(
      expect.objectContaining({ assignmentId: old.assignmentId, state: 'suspect' }),
    );
    const recover = {
      ...envelope('verified-exit'),
      runId: h.runId,
      assignmentId: old.assignmentId,
      expectedRevision: status.revision,
      expectedLeaseRevision: 0,
      proofKind: 'verified_stop',
      proofEvidenceDigest: hash(proof),
      note: 'Authenticated operator verified the named fake process exit',
    };
    expect((await h.request('recover', recover, tokens.other)).status).toBe(403);
    expect((await h.request('recover', recover)).status).toBe(200);
    expect(h.store.getTask(tenant, h.ids.a)?.attempt).toBe(0);
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toMatchObject([
      { sourceDigest: outcome.sourceDigest, assignmentId: work.assignmentId },
    ]);
    expect((await h.request('claim', oldClaim, tokens.other)).body.code).toBe('STALE_ASSIGNMENT');
    expect((await h.request('review', await h.reviewInput(old), tokens.other)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
    expect(
      (
        await h.request(
          'inbox_ack',
          {
            ...envelope('stale-ack'),
            scopeId: 'scope',
            sessionId: h.b.sessionId,
            generation: 0,
            role: 'reviewer',
            messageIds: [invite.messageId],
          },
          tokens.other,
        )
      ).body.code,
    ).toBe('STALE_ASSIGNMENT');
    const current = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'new-review'))
      .body as unknown as Assignment;
    expect(current.sourceDigest).toBe(outcome.sourceDigest);
    expect((await h.request('review', await h.reviewInput(current), tokens.other)).body.state).toBe(
      'accepted',
    );
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('ready');
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.recoveries).toMatchObject([
      { proofEvidenceDigest: hash(proof), processInstanceId: old.processInstanceId },
    ]);
  });
  it('recovers planning control with a fresh planning attempt while preserving the native graph', async () => {
    h = await coordinationHarness(kind, true);
    const old = (await h.claim('a', (await h.inbox('a', 'planner'))[0]!))
      .body as unknown as Assignment;
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(
      (
        await h.request('recover', {
          ...envelope('control-recovery'),
          runId: h.runId,
          assignmentId: old.assignmentId,
          expectedRevision: status.revision,
          expectedLeaseRevision: 0,
          proofKind: 'isolated_workspace',
          replacementWorkspaceId: 'workspace-a',
          proofEvidenceDigest: hash('operator verified separate control root'),
          note: 'Preserve native graph',
        })
      ).status,
    ).toBe(200);
    const current = (await h.claim('a', (await h.inbox('a', 'planner'))[0]!, 'new-planning'))
      .body as unknown as Assignment;
    expect(current.planningAttempt).toBe(1);
    expect(current.workspaceId).toBe('workspace-a');
    expect(current.designAuthorization).toEqual(old.designAuthorization);
    expect(
      (await h.request('lease_renew', renewal(old, 'old-control-renew'), tokens.contributor)).body
        .code,
    ).toBe('STALE_ASSIGNMENT');
    expect(h.store.listTasks(h.runId)).toEqual([]);
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments).toHaveLength(2);
  });
});

import { mcpResult } from '../helpers/shared-026';
describe.each(['memory', 'sqlite'] as const)('%s verified-stop replacement grants', (kind) => {
  it('rejects ungranted optional replacements atomically through HTTP/MCP and leaves the active assignment claimable only by its owner', async () => {
    h = await coordinationHarness(kind);
    const invitation = (await h.inbox('a', 'worker'))[0]!;
    const claim = h.claimInput('a', invitation);
    const work = (await h.request('claim', claim, tokens.contributor))
      .body as unknown as Assignment;
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    const before = h.store.getSharedRun(tenant, h.runId);
    const input = {
      ...envelope('bad-stop-replacement'),
      runId: h.runId,
      expectedRevision: status.revision,
      assignmentId: work.assignmentId,
      expectedLeaseRevision: 0,
      proofKind: 'verified_stop',
      proofEvidenceDigest: hash('operator stop attestation'),
      note: 'Stop proof does not grant another workspace',
      replacementWorkspaceId: 'not-granted-anywhere',
    };
    const http = await h.request('recover', input);
    expect(http.status).toBe(403);
    const operator = await h.loopbackMcp(tokens.operator);
    expect((await mcpResult(operator, 'recover', input)).body.code).toBe(http.body.code);
    expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
    expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
    expect((await h.request('claim', claim, tokens.contributor)).body.token).toBe(work.token);
  });
  it('accepts a granted verified-stop replacement and offers it to the permitted pool', async () => {
    h = await coordinationHarness(kind);
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(
      (
        await h.request('recover', {
          ...envelope('valid-stop-replacement'),
          runId: h.runId,
          expectedRevision: status.revision,
          assignmentId: work.assignmentId,
          expectedLeaseRevision: 0,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('operator verified exact process exit'),
          note: 'Use granted distinct replacement',
          replacementWorkspaceId: 'workspace-b',
        })
      ).status,
    ).toBe(200);
    expect((await h.inbox('a', 'worker')).filter((i) => i.taskId === h!.ids.a)).toEqual([]);
    const replacement = await h.claim(
      'b',
      (await h.inbox('b', 'worker')).find((i) => i.taskId === h!.ids.a)!,
      'replacement',
    );
    expect(replacement).toMatchObject({
      status: 200,
      body: { workspaceId: 'workspace-b', attempt: 1 },
    });
  });
});

describe.each(['memory', 'sqlite'] as const)(
  '%s replacement eligibility before fencing',
  (kind) => {
    it('refuses a replacement whose grant cannot satisfy required task capabilities', async () => {
      h = await coordinationHarness(kind);
      const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-b')!;
      h.store.putSharedGrant({ ...grant, capabilities: [] });
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      const before = h.store.getSharedRun(tenant, h.runId);
      const input = {
        ...envelope('missing-capability'),
        runId: h.runId,
        expectedRevision: status.revision,
        assignmentId: work.assignmentId,
        expectedLeaseRevision: 0,
        proofKind: 'verified_stop',
        replacementWorkspaceId: 'workspace-b',
        proofEvidenceDigest: hash('operator verified stop'),
        note: 'Stop proof cannot grant task capabilities',
      };
      expect((await h.request('recover', input)).status).toBe(403);
      expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
      expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
    });
    it('refuses a review replacement owned by the producer user', async () => {
      h = await coordinationHarness(kind);
      const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      await h.request('outcome', await h.outcomeInput(work), tokens.contributor);
      const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
        .body as unknown as Assignment;
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      const before = h.store.getSharedRun(tenant, h.runId);
      const input = {
        ...envelope('self-review-replacement'),
        runId: h.runId,
        expectedRevision: status.revision,
        assignmentId: review.assignmentId,
        expectedLeaseRevision: 0,
        proofKind: 'verified_stop',
        replacementWorkspaceId: 'workspace-a',
        proofEvidenceDigest: hash('operator verified review stop'),
        note: 'Replacement still requires independent reviewer',
      };
      expect((await h.request('recover', input)).status).toBe(403);
      expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toHaveLength(1);
    });
  },
);

describe.each(['memory', 'sqlite'] as const)('%s verified-stop safe reuse', (kind) => {
  it.each([false, true])(
    'preserves legitimate default/explicit current-workspace recovery (%s)',
    async (explicit) => {
      h = await coordinationHarness(kind);
      const old = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      const input = {
        ...envelope('safe-reuse'),
        runId: h.runId,
        expectedRevision: status.revision,
        assignmentId: old.assignmentId,
        expectedLeaseRevision: 0,
        proofKind: 'verified_stop',
        proofEvidenceDigest: hash('operator verified exact named process exit'),
        note: 'Reuse current granted workspace only after verified cessation',
        ...(explicit ? { replacementWorkspaceId: old.workspaceId } : {}),
      };
      expect((await h.request('recover', input)).status).toBe(200);
      const next = await h.claim(
        'a',
        (await h.inbox('a', 'worker')).find((i) => i.taskId === h!.ids.a)!,
        'safe-replacement',
      );
      expect(next).toMatchObject({
        status: 200,
        body: { workspaceId: old.workspaceId, attempt: 1 },
      });
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.quarantines).toEqual([]);
    },
  );
});

describe.each(['memory', 'sqlite'] as const)('%s selected-member recovery authority', (kind) => {
  it.each(['verified_stop', 'isolated_workspace'] as const)(
    'rejects incompatible %s replacement before fencing or changing selection',
    async (proofKind) => {
      h = await coordinationHarness(kind);
      const first = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'first'))
        .body as unknown as Assignment;
      const taskId = h.publishFixtureWork('selected-member');
      const metadata = h.store.getSharedRun(tenant, h.runId)!;
      metadata.taskLabels[taskId]!.selectedMemberId = first.memberId;
      h.store.putSharedRun(metadata);
      const invite = (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!;
      expect((await h.inbox('b', 'worker')).some((i) => i.taskId === taskId)).toBe(false);
      const claim = h.claimInput('a', invite, 'selected');
      const work = (await h.request('claim', claim, tokens.contributor))
        .body as unknown as Assignment;
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      const before = {
        metadata: h.store.getSharedRun(tenant, h.runId),
        tasks: h.store.listTasks(h.runId),
        members: h.store.listCrewMembers(h.runId),
        revision: status.revision,
      };
      const input = {
        ...envelope('recover-selected'),
        runId: h.runId,
        expectedRevision: status.revision,
        assignmentId: work.assignmentId,
        expectedLeaseRevision: 0,
        proofKind,
        replacementWorkspaceId: 'workspace-b',
        proofEvidenceDigest: hash('operator checked selected-member recovery'),
        note: 'A workspace grant cannot override the selected member',
      };
      const http = await h.request('recover', input);
      expect(http.status).toBe(403);
      const operator = await h.loopbackMcp(tokens.operator);
      expect((await mcpResult(operator, 'recover', input)).body.code).toBe(http.body.code);
      expect({
        metadata: h.store.getSharedRun(tenant, h.runId),
        tasks: h.store.listTasks(h.runId),
        members: h.store.listCrewMembers(h.runId),
        revision: (
          await h.request('status', {
            contractVersion: '1.0',
            correlationId: 'status',
            runId: h.runId,
          })
        ).body.revision,
      }).toEqual(before);
      expect((await h.request('claim', claim, tokens.contributor)).body.token).toBe(work.token);
    },
  );
  it('recovers verified-stop work on its current selected member without changing selection', async () => {
    h = await coordinationHarness(kind);
    const first = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'first'))
      .body as unknown as Assignment;
    const taskId = h.publishFixtureWork('selected-member');
    const metadata = h.store.getSharedRun(tenant, h.runId)!;
    metadata.taskLabels[taskId]!.selectedMemberId = first.memberId;
    h.store.putSharedRun(metadata);
    const old = (
      await h.claim(
        'a',
        (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!,
        'selected',
      )
    ).body as unknown as Assignment;
    const status = (
      await h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId })
    ).body;
    expect(
      (
        await h.request('recover', {
          ...envelope('recover-compatible'),
          runId: h.runId,
          expectedRevision: status.revision,
          assignmentId: old.assignmentId,
          expectedLeaseRevision: 0,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('operator verified selected process stop'),
          note: 'Retain the accepted selected member',
          replacementWorkspaceId: old.workspaceId,
        })
      ).status,
    ).toBe(200);
    const next = await h.claim(
      'a',
      (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!,
      'next-selected',
    );
    expect(next).toMatchObject({
      status: 200,
      body: { memberId: first.memberId, attempt: 1, workspaceId: old.workspaceId },
    });
    expect(h.store.getSharedRun(tenant, h.runId)!.taskLabels[taskId]!.selectedMemberId).toBe(
      first.memberId,
    );
  });
});

import { grantInput, registerInput, workspace } from '../helpers/shared-026';
describe.each(['memory', 'sqlite'] as const)(
  '%s selected-member isolated recovery control',
  (kind) => {
    it('permits a distinct granted isolated workspace belonging to the current selected session', async () => {
      h = await coordinationHarness(kind);
      const extra = { ...workspace, id: 'workspace-extra' };
      h.shared.credentials[1]!.workspaces.push(extra);
      const granted = [...h.store.getSharedGrant(tenant, 'scope', 'pool-a')!.workspaces, extra];
      expect(
        (
          await h.request(
            'grant_put',
            { ...grantInput('extend-root-grant'), expectedRevision: 1, workspaces: granted },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
      const registration = await h.request(
        'host_register',
        { ...registerInput('extended-registration'), workspaceIds: granted.map((w) => w.id) },
        tokens.contributor,
      );
      expect(registration.status).toBe(200);
      Object.assign(h.a, registration.body);
      const first = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'first'))
        .body as unknown as Assignment;
      const taskId = h.publishFixtureWork('selected-member');
      const metadata = h.store.getSharedRun(tenant, h.runId)!;
      metadata.taskLabels[taskId]!.selectedMemberId = first.memberId;
      h.store.putSharedRun(metadata);
      const old = (
        await h.claim(
          'a',
          (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!,
          'selected',
        )
      ).body as unknown as Assignment;
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      const input = {
        ...envelope('selected-isolation'),
        runId: h.runId,
        expectedRevision: status.revision,
        assignmentId: old.assignmentId,
        expectedLeaseRevision: 0,
        proofKind: 'isolated_workspace',
        replacementWorkspaceId: extra.id,
        proofEvidenceDigest: hash('operator checked distinct selected-member root'),
        note: 'Retain selection and quarantine old root',
      };
      const operator = await h.loopbackMcp(tokens.operator);
      expect((await mcpResult(operator, 'recover', input)).isError).toBe(false);
      const next = await h.claim(
        'a',
        (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!,
        'selected-replacement',
      );
      expect(next).toMatchObject({
        status: 200,
        body: { memberId: first.memberId, attempt: 1, workspaceId: extra.id },
      });
      expect(h.store.getSharedRun(tenant, h.runId)!.taskLabels[taskId]!.selectedMemberId).toBe(
        first.memberId,
      );
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.quarantines).toContainEqual(
        expect.objectContaining({ assignmentId: old.assignmentId, workspaceId: old.workspaceId }),
      );
    });
  },
);

describe.each(['memory', 'sqlite'] as const)(
  '%s selected worker and independent reviewer recovery',
  (kind) => {
    it('recovers reviewer B in its own workspace while preserving selected worker A and completed source', async () => {
      h = await coordinationHarness(kind);
      const first = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'first'))
        .body as unknown as Assignment;
      const taskId = h.publishFixtureWork('selected-review-control');
      const metadata = h.store.getSharedRun(tenant, h.runId)!;
      metadata.taskLabels[taskId]!.selectedMemberId = first.memberId;
      h.store.putSharedRun(metadata);
      const work = (
        await h.claim(
          'a',
          (await h.inbox('a', 'worker')).find((i) => i.taskId === taskId)!,
          'selected',
        )
      ).body as unknown as Assignment;
      const outcome = await h.outcomeInput(work);
      for (const artifact of outcome.artifacts)
        artifact.shareWithTaskIds = [...artifact.shareWithTaskIds, taskId];
      expect((await h.request('outcome', outcome, tokens.contributor)).status).toBe(200);
      expect((await h.inbox('a', 'reviewer')).some((i) => i.taskId === taskId)).toBe(false);
      const review = (
        await h.claim(
          'b',
          (await h.inbox('b', 'reviewer')).find((i) => i.taskId === taskId)!,
          'review',
        )
      ).body as unknown as Assignment;
      expect(review.workspaceId).toBe('workspace-b');
      expect(review.memberId).not.toBe(first.memberId);
      const status = (
        await h.request('status', {
          contractVersion: '1.0',
          correlationId: 'status',
          runId: h.runId,
        })
      ).body;
      const beforeOutcomes = h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes;
      const input = {
        ...envelope('independent-review-recovery'),
        runId: h.runId,
        expectedRevision: status.revision,
        assignmentId: review.assignmentId,
        expectedLeaseRevision: 0,
        proofKind: 'verified_stop',
        replacementWorkspaceId: 'workspace-b',
        proofEvidenceDigest: hash('operator verified independent reviewer process exit'),
        note: 'Worker selector must not restrict independent reviewer workspace',
      };
      const operator = await h.loopbackMcp(tokens.operator);
      expect((await mcpResult(operator, 'recover', input)).isError).toBe(false);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.outcomes).toEqual(beforeOutcomes);
      expect(h.store.getSharedRun(tenant, h.runId)!.taskLabels[taskId]!.selectedMemberId).toBe(
        first.memberId,
      );
      expect(h.store.getTask(tenant, taskId)?.attempt).toBe(0);
      const next = await h.claim(
        'b',
        (await h.inbox('b', 'reviewer')).find((i) => i.taskId === taskId)!,
        'review-replacement',
      );
      expect(next).toMatchObject({
        status: 200,
        body: {
          kind: 'review',
          workspaceId: 'workspace-b',
          sourceDigest: outcome.sourceDigest,
          attempt: 0,
        },
      });
      const replacement = next.body as unknown as Assignment;
      expect(replacement.memberId).not.toBe(first.memberId);
      expect((await h.request('review', await h.reviewInput(review), tokens.other)).body.code).toBe(
        'STALE_ASSIGNMENT',
      );
      expect(
        (await h.request('review', await h.reviewInput(replacement), tokens.other)).body.state,
      ).toBe('accepted');
    });
  },
);
