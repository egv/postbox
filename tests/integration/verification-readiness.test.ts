import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import { buildServices } from '../../src/services/container';
import { FakeProjectResolver } from '../../src/services/project-resolver';
import { FakeSpawner } from '../../src/services/spawner';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { FakeWaker } from '../helpers';
import {
  envelope,
  grantInput,
  mcpResult,
  registerInput,
  scopeInput,
  sharedHarness,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

const digest = (seed: string) => createHash('sha256').update(seed).digest('hex');

const checkA = 'synthetic.alpha-probe';
const checkB = 'synthetic.beta-probe';
const checkTagless = 'synthetic.tagless-probe';
const pinA = {
  profileVersion: '1.0.0',
  profileDigest: digest('profile:alpha'),
  inputsDigest: digest('inputs:alpha'),
  requiredCapabilities: ['typescript'],
};
const pinB = {
  profileVersion: '2.0.0',
  profileDigest: digest('profile:beta'),
  inputsDigest: digest('inputs:beta'),
  requiredCapabilities: ['typescript'],
};
const pinTagless = {
  profileVersion: '1.0.0',
  profileDigest: digest('profile:tagless'),
  inputsDigest: digest('inputs:tagless'),
};

function makeOffer(
  nowMs: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    scopeId: 'scope',
    checkId: checkA,
    profileVersion: pinA.profileVersion,
    profileDigest: pinA.profileDigest,
    inputsDigest: pinA.inputsDigest,
    requiredCapabilities: ['typescript'],
    probedAt: new Date(nowMs - 1_000).toISOString(),
    expiresAt: new Date(nowMs + 60_000).toISOString(),
    probeDigest: digest('probe:alpha:1'),
    ...overrides,
  };
}

async function setupScopeAndGrant(
  h: Awaited<ReturnType<typeof sharedHarness>>,
  options: {
    policy?: 'default' | 'absent' | 'empty';
    roles?: string[];
    capabilities?: string[];
  } = {},
) {
  const mode = options.policy ?? 'default';
  const scope = {
    ...scopeInput('scope-init'),
    ...(mode === 'absent'
      ? {}
      : mode === 'empty'
        ? {
            verificationPolicy: {
              rules: [],
              checks: {},
            },
          }
        : {
            verificationPolicy: {
              policyVersion: 'policy-v1',
              checks: {
                [checkA]: pinA,
                [checkB]: pinB,
                [checkTagless]: pinTagless,
              },
              rules: [
                {
                  id: 'qa-alpha',
                  match: { labels: ['alpha'], roles: ['qa'] },
                  requireChecks: [checkA],
                },
              ],
            },
          }),
  };
  const scopeRes = await h.request('scope_put', scope, tokens.operator);
  expect(scopeRes.status).toBe(200);

  const grantRes = await h.request(
    'grant_put',
    {
      ...grantInput('grant-init'),
      roles: options.roles ?? ['worker'],
      capabilities: options.capabilities ?? ['typescript'],
      workspaces: [workspace],
    },
    tokens.contributor,
  );
  expect(grantRes.status).toBe(200);
}

describe.each(['memory', 'sqlite'] as const)(
  '%s verification readiness transport (B3a)',
  (kind) => {
    it('accepts valid scoped readiness offers over HTTP and MCP, persists them, and survives SQLite reopen', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        const mcpClient = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });

        const nowMs = h.clock.now().getTime();
        const offerA = makeOffer(nowMs);
        const regRes = await h.request(
          'host_register',
          {
            ...registerInput('reg-http-1'),
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [offerA],
          },
          tokens.contributor,
        );
        expect(regRes.status).toBe(200);
        expect(regRes.body.readiness).toEqual([offerA]);
        expect(regRes.body.roles).toEqual(['worker']);

        const sessionId = String(regRes.body.sessionId);
        const generation = Number(regRes.body.generation);
        const storedAfterRegister = h.store.getSharedSession(tenant, sessionId);
        expect(storedAfterRegister?.readiness).toEqual([offerA]);
        expect(storedAfterRegister?.readinessBinding).toEqual({ sessionId, generation });

        h.clock.advanceMs(2_000);
        const tAfterReg = h.clock.now().getTime();
        const offerB = makeOffer(tAfterReg, {
          checkId: checkB,
          profileVersion: pinB.profileVersion,
          profileDigest: pinB.profileDigest,
          inputsDigest: pinB.inputsDigest,
          probeDigest: digest('probe:beta:1'),
        });
        const hbMcp = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-mcp-1'),
          scopeId: 'scope',
          sessionId,
          generation,
          activity: 'ready',
          readiness: [offerA, offerB],
        });
        expect(hbMcp.isError).toBe(false);
        expect(hbMcp.body.readiness).toEqual([offerA, offerB]);

        if (kind === 'sqlite') {
          const reopened = new SqliteStore(h.dbPath);
          try {
            const persisted = reopened.getSharedSession(tenant, sessionId);
            expect(persisted?.readiness).toEqual([offerA, offerB]);
            expect(persisted?.readinessBinding).toEqual({ sessionId, generation });
          } finally {
            reopened.close();
          }
        }
      } finally {
        await h.close();
      }
    });

    it('rejects stale, future-skewed, over-TTL, zero-TTL, cross-scope, unauthorized, unapproved, wrong-generation, and mismatched-replay offers', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        const mcpClient = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });
        const nowMs = h.clock.now().getTime();

        const regRejectedCases: Array<{
          name: string;
          readiness: Record<string, unknown>[];
          expectedCode: string;
          expectedStatus: number;
        }> = [
          {
            name: 'expired',
            readiness: [makeOffer(nowMs, { expiresAt: new Date(nowMs - 1).toISOString() })],
            expectedCode: 'BAD_REQUEST',
            expectedStatus: 400,
          },
          {
            name: 'zero-ttl-within-skew',
            readiness: [
              makeOffer(nowMs, {
                probedAt: new Date(nowMs + 1_000).toISOString(),
                expiresAt: new Date(nowMs + 1_000).toISOString(),
              }),
            ],
            expectedCode: 'BAD_REQUEST',
            expectedStatus: 400,
          },
          {
            name: 'future-skewed',
            readiness: [makeOffer(nowMs, { probedAt: new Date(nowMs + 60_000).toISOString() })],
            expectedCode: 'BAD_REQUEST',
            expectedStatus: 400,
          },
          {
            name: 'over-ttl',
            readiness: [
              makeOffer(nowMs, {
                probedAt: new Date(nowMs - 1_000).toISOString(),
                expiresAt: new Date(nowMs + 301_000).toISOString(),
              }),
            ],
            expectedCode: 'BAD_REQUEST',
            expectedStatus: 400,
          },
          {
            name: 'cross-scope',
            readiness: [makeOffer(nowMs, { scopeId: 'other-scope' })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
          {
            name: 'unauthorized-capability',
            readiness: [makeOffer(nowMs, { requiredCapabilities: ['gpu'] })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
          {
            name: 'reserved-qa-capability',
            readiness: [makeOffer(nowMs, { requiredCapabilities: ['qa'] })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
          {
            name: 'invalid-profile-version-token',
            readiness: [makeOffer(nowMs, { profileVersion: '1.0.0\nbad' })],
            expectedCode: 'BAD_REQUEST',
            expectedStatus: 400,
          },
          {
            name: 'invalid-capability-token',
            readiness: [makeOffer(nowMs, { requiredCapabilities: ['bad tag'] })],
            expectedCode: 'BAD_REQUEST',
            expectedStatus: 400,
          },
          {
            name: 'unapproved-check',
            readiness: [makeOffer(nowMs, { checkId: 'synthetic.unapproved' })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
          {
            name: 'mismatched-profile-digest',
            readiness: [makeOffer(nowMs, { profileDigest: digest('wrong-profile') })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
          {
            name: 'mismatched-profile-version',
            readiness: [makeOffer(nowMs, { profileVersion: '9.9.9' })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
          {
            name: 'mismatched-inputs-digest',
            readiness: [makeOffer(nowMs, { inputsDigest: digest('wrong-inputs') })],
            expectedCode: 'FORBIDDEN',
            expectedStatus: 403,
          },
        ];

        for (const testCase of regRejectedCases) {
          const payload = {
            ...registerInput(`reg-bad-${testCase.name}`),
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: testCase.readiness,
          };
          const httpRes = await h.request('host_register', payload, tokens.contributor);
          expect(httpRes.status, testCase.name).toBe(testCase.expectedStatus);
          expect(httpRes.body.code, testCase.name).toBe(testCase.expectedCode);

          const mcpRes = await mcpResult(mcpClient, 'host_register', {
            ...payload,
            requestId: `reg-bad-mcp-${testCase.name}`,
          });
          expect(mcpRes.isError, testCase.name).toBe(true);
          expect(mcpRes.body.code, testCase.name).toBe(testCase.expectedCode);
        }

        // Valid registration followed by duplicate requestId replay with changed readiness -> CONFLICT.
        const validOffer = makeOffer(nowMs);
        const regPayload = {
          ...registerInput('reg-valid-replay'),
          roles: ['worker'],
          capabilities: ['typescript'],
          readiness: [validOffer],
        };
        const regOk = await h.request('host_register', regPayload, tokens.contributor);
        expect(regOk.status).toBe(200);
        const sessionId = String(regOk.body.sessionId);
        const generation = Number(regOk.body.generation);

        const changedReplay = await h.request(
          'host_register',
          {
            ...regPayload,
            readiness: [makeOffer(nowMs, { probeDigest: digest('probe:tampered') })],
          },
          tokens.contributor,
        );
        expect(changedReplay.status).toBe(409);
        expect(changedReplay.body.code).toBe('CONFLICT');

        // Re-registering with a fresh probe advances generation and fences the previous session.
        h.clock.advanceMs(2_000);
        const nextNow = h.clock.now().getTime();
        const reg2 = await h.request(
          'host_register',
          {
            ...registerInput('reg-gen-2'),
            bootId: 'boot-2',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [makeOffer(nextNow, { probeDigest: digest('probe:gen-2') })],
          },
          tokens.contributor,
        );
        expect(reg2.status).toBe(200);
        expect(Number(reg2.body.generation)).toBe(generation + 1);

        const oldHeartbeat = await h.request(
          'heartbeat',
          {
            ...envelope('hb-wrong-gen'),
            scopeId: 'scope',
            sessionId,
            generation,
            activity: 'stale-gen',
            readiness: [validOffer],
          },
          tokens.contributor,
        );
        expect(oldHeartbeat.status).toBe(409);
        expect(oldHeartbeat.body.code).toBe('STALE_ASSIGNMENT');
      } finally {
        await h.close();
      }
    });

    it('withdraws offers on omission or empty list, fences prior offers on restart, keeps legacy callers unchanged, and never escalates privileges', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        // Legacy registration omitting readiness does not advertise readiness.
        const legacyReg = await h.request(
          'host_register',
          {
            ...registerInput('reg-legacy'),
            roles: ['worker'],
            capabilities: ['typescript'],
          },
          tokens.contributor,
        );
        expect(legacyReg.status).toBe(200);
        expect('readiness' in legacyReg.body).toBe(false);
        const s1 = String(legacyReg.body.sessionId);
        const g1 = Number(legacyReg.body.generation);
        expect(h.store.getSharedSession(tenant, s1)?.readiness).toBeUndefined();

        // Submitting fresh post-snapshot readiness offers on heartbeat never widens roles or capabilities.
        h.clock.advanceMs(2_000);
        const t0 = h.clock.now().getTime();
        const offerA = makeOffer(t0);
        const offerB = makeOffer(t0, {
          checkId: checkB,
          profileVersion: pinB.profileVersion,
          profileDigest: pinB.profileDigest,
          inputsDigest: pinB.inputsDigest,
          probeDigest: digest('probe:beta:1'),
        });
        const hbAdd = await h.request(
          'heartbeat',
          {
            ...envelope('hb-add-both'),
            scopeId: 'scope',
            sessionId: s1,
            generation: g1,
            activity: 'probed',
            readiness: [offerA, offerB],
          },
          tokens.contributor,
        );
        expect(hbAdd.status).toBe(200);
        expect(hbAdd.body.readiness).toEqual([offerA, offerB]);
        expect(hbAdd.body.roles).toEqual(['worker']);
        expect(h.store.getSharedSession(tenant, s1)?.capabilities).toEqual(['typescript']);
        expect(h.store.getSharedSession(tenant, s1)?.roles).toEqual(['worker']);

        // Dropping one profile immediately withdraws it.
        const hbDrop = await h.request(
          'heartbeat',
          {
            ...envelope('hb-drop-b'),
            scopeId: 'scope',
            sessionId: s1,
            generation: g1,
            activity: 'dropped-b',
            readiness: [offerA],
          },
          tokens.contributor,
        );
        expect(hbDrop.status).toBe(200);
        expect(hbDrop.body.readiness).toEqual([offerA]);

        // Omitting readiness clears active readiness offers immediately.
        const hbOmit = await h.request(
          'heartbeat',
          {
            ...envelope('hb-omit'),
            scopeId: 'scope',
            sessionId: s1,
            generation: g1,
            activity: 'legacy-hb',
          },
          tokens.contributor,
        );
        expect(hbOmit.status).toBe(200);
        expect('readiness' in hbOmit.body).toBe(false);
        expect(h.store.getSharedSession(tenant, s1)?.readiness).toBeUndefined();

        // Explicit fresh probe after omission recovers readiness, then empty list withdraws again.
        h.clock.advanceMs(2_000);
        const t1 = h.clock.now().getTime();
        const freshOfferA = makeOffer(t1, { probeDigest: digest('probe:alpha:fresh-1') });
        const hbRestore = await h.request(
          'heartbeat',
          {
            ...envelope('hb-restore'),
            scopeId: 'scope',
            sessionId: s1,
            generation: g1,
            activity: 'restored',
            readiness: [freshOfferA],
          },
          tokens.contributor,
        );
        expect(hbRestore.status).toBe(200);
        expect(hbRestore.body.readiness).toEqual([freshOfferA]);

        const hbEmpty = await h.request(
          'heartbeat',
          {
            ...envelope('hb-empty'),
            scopeId: 'scope',
            sessionId: s1,
            generation: g1,
            activity: 'withdrawn',
            readiness: [],
          },
          tokens.contributor,
        );
        expect(hbEmpty.status).toBe(200);
        expect('readiness' in hbEmpty.body).toBe(false);
        expect(h.store.getSharedSession(tenant, s1)?.readiness).toBeUndefined();

        // Re-register with a fresh post-withdrawal probe: s1 is fenced and its offers are cleared.
        h.clock.advanceMs(2_000);
        const t2 = h.clock.now().getTime();
        const freshOfferB = makeOffer(t2, {
          checkId: checkB,
          profileVersion: pinB.profileVersion,
          profileDigest: pinB.profileDigest,
          inputsDigest: pinB.inputsDigest,
          probeDigest: digest('probe:beta:fresh-after-restart'),
        });
        const restarted = await h.request(
          'host_register',
          {
            ...registerInput('reg-restart'),
            bootId: 'boot-restart',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [freshOfferB],
          },
          tokens.contributor,
        );
        expect(restarted.status).toBe(200);
        expect(restarted.body.generation).toBe(g1 + 1);
        expect(restarted.body.readiness).toEqual([freshOfferB]);

        const fencedOld = h.store.getSharedSession(tenant, s1);
        expect(fencedOld?.status).toBe('fenced');
        expect(fencedOld?.readiness).toBeUndefined();
        expect(fencedOld?.readinessBinding).toBeUndefined();
      } finally {
        await h.close();
      }
    });

    it('rejects replayed and reordered readiness reports across replacement, withdrawal, restart, and SQLite reopen while preserving exact-request retries', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        const mcpClient = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });

        const t0 = h.clock.now().getTime();
        const offerA = makeOffer(t0, {
          probedAt: new Date(t0 - 1_000).toISOString(),
          expiresAt: new Date(t0 + 120_000).toISOString(),
          probeDigest: digest('probe:replay:a'),
        });
        const reg0 = await h.request(
          'host_register',
          {
            ...registerInput('reg-replay-0'),
            bootId: 'boot-replay-0',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [offerA],
          },
          tokens.contributor,
        );
        expect(reg0.status).toBe(200);
        const s0 = String(reg0.body.sessionId);
        const g0 = Number(reg0.body.generation);

        // Newer offer B replaces A for the same checkId.
        h.clock.advanceMs(2_000);
        const t1 = h.clock.now().getTime();
        const offerB = makeOffer(t1, {
          probedAt: new Date(t1 - 500).toISOString(),
          expiresAt: new Date(t1 + 120_000).toISOString(),
          probeDigest: digest('probe:replay:b'),
        });
        const hbBPayload = {
          ...envelope('hb-replay-b'),
          scopeId: 'scope',
          sessionId: s0,
          generation: g0,
          activity: 'replaced',
          readiness: [offerB],
        };
        const hbB = await mcpResult(mcpClient, 'heartbeat', hbBPayload);
        expect(hbB.isError).toBe(false);
        expect(hbB.body.readiness).toEqual([offerB]);

        // Replaying old A under a new request ID after replacement must fail closed.
        const replayAAfterB = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-replay-a-after-b'),
          scopeId: 'scope',
          sessionId: s0,
          generation: g0,
          activity: 'reordered',
          readiness: [offerA],
        });
        expect(replayAAfterB.isError).toBe(true);
        expect(replayAAfterB.body.code).toBe('CONFLICT');
        expect(h.store.getSharedSession(tenant, s0)?.readiness).toEqual([offerB]);

        // Re-sending active B verbatim is a valid keep-alive, but mutating its expiry with same probeDigest fails.
        const keepAliveB = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-keepalive-b'),
          scopeId: 'scope',
          sessionId: s0,
          generation: g0,
          activity: 'keepalive',
          readiness: [offerB],
        });
        expect(keepAliveB.isError).toBe(false);
        expect(keepAliveB.body.readiness).toEqual([offerB]);

        const tamperedB = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-tampered-b'),
          scopeId: 'scope',
          sessionId: s0,
          generation: g0,
          activity: 'tampered',
          readiness: [
            makeOffer(t1, { ...offerB, expiresAt: new Date(t1 + 180_000).toISOString() }),
          ],
        });
        expect(tamperedB.isError).toBe(true);
        expect(tamperedB.body.code).toBe('CONFLICT');

        // Withdraw all readiness offers.
        h.clock.advanceMs(2_000);
        const tWithdraw = h.clock.now().getTime();
        const hbWithdraw = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-replay-withdraw'),
          scopeId: 'scope',
          sessionId: s0,
          generation: g0,
          activity: 'withdrawn',
          readiness: [],
        });
        expect(hbWithdraw.isError).toBe(false);
        expect(h.store.getSharedSession(tenant, s0)?.readiness).toBeUndefined();

        // Advance clock and replay old A, old B, and a forged pre-withdrawal offer under new request IDs.
        h.clock.advanceMs(5_000);
        const tAfter = h.clock.now().getTime();
        for (const [label, staleOffer] of [
          ['old-a', offerA],
          ['old-b', offerB],
          [
            'pre-withdraw-new-digest',
            makeOffer(tAfter, {
              probedAt: new Date(tWithdraw).toISOString(),
              expiresAt: new Date(tAfter + 60_000).toISOString(),
              probeDigest: digest('probe:replay:pre-withdraw'),
            }),
          ],
        ] as const) {
          const res = await mcpResult(mcpClient, 'heartbeat', {
            ...envelope(`hb-replay-${label}`),
            scopeId: 'scope',
            sessionId: s0,
            generation: g0,
            activity: label,
            readiness: [staleOffer],
          });
          expect(res.isError, label).toBe(true);
          expect(res.body.code, label).toBe('CONFLICT');
          expect(h.store.getSharedSession(tenant, s0)?.readiness, label).toBeUndefined();
        }

        // Exact-request retry (FR-008) of hb-replay-b returns cached response without reinstating readiness.
        const exactRetryB = await mcpResult(mcpClient, 'heartbeat', hbBPayload);
        expect(exactRetryB.isError).toBe(false);
        expect(exactRetryB.body.readiness).toEqual([offerB]);
        expect(h.store.getSharedSession(tenant, s0)?.readiness).toBeUndefined();

        // SQLite persistence check: history survives reopen.
        if (kind === 'sqlite') {
          const reopened = new SqliteStore(h.dbPath);
          try {
            const persisted = reopened.getSharedSession(tenant, s0);
            expect(persisted?.readiness).toBeUndefined();
            expect(persisted?.readinessHistory?.[checkA]).toBeDefined();
          } finally {
            reopened.close();
          }
        }

        // Fresh recovery probe after withdrawal succeeds.
        const offerC = makeOffer(tAfter, {
          probedAt: new Date(tAfter - 1_000).toISOString(),
          expiresAt: new Date(tAfter + 60_000).toISOString(),
          probeDigest: digest('probe:replay:c-fresh'),
        });
        const hbRecover = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-replay-recover-c'),
          scopeId: 'scope',
          sessionId: s0,
          generation: g0,
          activity: 'recovered',
          readiness: [offerC],
        });
        expect(hbRecover.isError).toBe(false);
        expect(hbRecover.body.readiness).toEqual([offerC]);

        // Re-registering with a new bootId and unchanged offerC (or withdrawn offerA) must fail closed.
        for (const [label, replayed] of [
          ['unchanged-c', offerC],
          ['withdrawn-a', offerA],
        ] as const) {
          const badRestart = await h.request(
            'host_register',
            {
              ...registerInput(`reg-replay-restart-bad-${label}`),
              bootId: `boot-bad-${label}`,
              roles: ['worker'],
              capabilities: ['typescript'],
              readiness: [replayed],
            },
            tokens.contributor,
          );
          expect(badRestart.status, label).toBe(409);
          expect(badRestart.body.code, label).toBe('CONFLICT');
          expect(h.store.getSharedSession(tenant, s0)?.status, label).toBe('active');
        }

        // Restarting with a fresh probe succeeds and fences s0.
        h.clock.advanceMs(2_000);
        const tRestart = h.clock.now().getTime();
        const offerD = makeOffer(tRestart, {
          probedAt: new Date(tRestart - 500).toISOString(),
          expiresAt: new Date(tRestart + 60_000).toISOString(),
          probeDigest: digest('probe:replay:d-fresh-restart'),
        });
        const restartOk = await h.request(
          'host_register',
          {
            ...registerInput('reg-replay-restart-ok'),
            bootId: 'boot-replay-1',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [offerD],
          },
          tokens.contributor,
        );
        expect(restartOk.status).toBe(200);
        expect(restartOk.body.generation).toBe(g0 + 1);
        expect(restartOk.body.readiness).toEqual([offerD]);
        expect(h.store.getSharedSession(tenant, s0)?.status).toBe('fenced');
        expect(h.store.getSharedSession(tenant, s0)?.readiness).toBeUndefined();

        // Restarting without readiness clears active offers and rejects pre-restart probes on heartbeat.
        h.clock.advanceMs(2_000);
        const tRestartEmpty = h.clock.now().getTime();
        const restartEmpty = await h.request(
          'host_register',
          {
            ...registerInput('reg-replay-restart-empty'),
            bootId: 'boot-replay-2',
            roles: ['worker'],
            capabilities: ['typescript'],
          },
          tokens.contributor,
        );
        expect(restartEmpty.status).toBe(200);
        const s2 = String(restartEmpty.body.sessionId);
        const g2 = Number(restartEmpty.body.generation);

        const preRestartHb = await h.request(
          'heartbeat',
          {
            ...envelope('hb-pre-restart-probe'),
            scopeId: 'scope',
            sessionId: s2,
            generation: g2,
            activity: 'stale-restart',
            readiness: [
              makeOffer(tRestartEmpty, {
                probedAt: new Date(tRestartEmpty - 100).toISOString(),
                expiresAt: new Date(tRestartEmpty + 60_000).toISOString(),
                probeDigest: digest('probe:replay:pre-restart'),
              }),
            ],
          },
          tokens.contributor,
        );
        expect(preRestartHb.status).toBe(409);
        expect(preRestartHb.body.code).toBe('CONFLICT');

        h.clock.advanceMs(2_000);
        const tPostRestart = h.clock.now().getTime();
        const postRestartOffer = makeOffer(tPostRestart, {
          probedAt: new Date(tPostRestart - 100).toISOString(),
          expiresAt: new Date(tPostRestart + 60_000).toISOString(),
          probeDigest: digest('probe:replay:post-restart'),
        });
        const postRestartHb = await h.request(
          'heartbeat',
          {
            ...envelope('hb-post-restart-probe'),
            scopeId: 'scope',
            sessionId: s2,
            generation: g2,
            activity: 'fresh-after-restart',
            readiness: [postRestartOffer],
          },
          tokens.contributor,
        );
        expect(postRestartHb.status).toBe(200);
        expect(postRestartHb.body.readiness).toEqual([postRestartOffer]);
      } finally {
        await h.close();
      }
    });

    it('rejects delayed pre-boundary probes after repeated withdrawals, empty restarts, omitted restarts, never-seen checks, and SQLite coordinator reopen', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        const mcpClient = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });

        const taglessOffer = (
          nowMs: number,
          probedAtMs: number,
          seed: string,
          overrides: Record<string, unknown> = {},
        ) =>
          makeOffer(nowMs, {
            checkId: checkTagless,
            profileVersion: pinTagless.profileVersion,
            profileDigest: pinTagless.profileDigest,
            inputsDigest: pinTagless.inputsDigest,
            requiredCapabilities: [],
            probedAt: new Date(probedAtMs).toISOString(),
            expiresAt: new Date(nowMs + 120_000).toISOString(),
            probeDigest: digest(seed),
            ...overrides,
          });

        // Variant 1: A at t0 -> [] at +1s -> probe B at +2s (delayed) -> [] at +3s -> deliver B by MCP at +4s.
        const t0 = h.clock.now().getTime();
        const offerA = taglessOffer(t0, t0 - 1_000, 'probe:boundary:a');
        const reg1 = await h.request(
          'host_register',
          {
            ...registerInput('reg-boundary-1'),
            bootId: 'boot-boundary-1',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [offerA],
          },
          tokens.contributor,
        );
        expect(reg1.status).toBe(200);
        const s1 = String(reg1.body.sessionId);
        const g1 = Number(reg1.body.generation);

        h.clock.advanceMs(1_000);
        const hbW1 = await h.request(
          'heartbeat',
          {
            ...envelope('hb-boundary-w1'),
            scopeId: 'scope',
            sessionId: s1,
            generation: g1,
            activity: 'withdraw-1',
            readiness: [],
          },
          tokens.contributor,
        );
        expect(hbW1.status).toBe(200);

        // Probe B captured at +2s, delayed in transit.
        const delayedBTime = t0 + 2_000;
        h.clock.advanceMs(2_000); // now +3s
        const hbW2Payload = {
          ...envelope('hb-boundary-w2'),
          scopeId: 'scope',
          sessionId: s1,
          generation: g1,
          activity: 'withdraw-2',
          readiness: [],
        };
        const hbW2 = await h.request('heartbeat', hbW2Payload, tokens.contributor);
        expect(hbW2.status).toBe(200);

        h.clock.advanceMs(1_000); // now +4s
        const t4 = h.clock.now().getTime();
        const delayedB = taglessOffer(t4, delayedBTime, 'probe:boundary:b-delayed');
        const lateB = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-late-b'),
          scopeId: 'scope',
          sessionId: s1,
          generation: g1,
          activity: 'late-b',
          readiness: [delayedB],
        });
        expect(lateB.isError).toBe(true);
        expect(lateB.body.code).toBe('CONFLICT');
        expect(h.store.getSharedSession(tenant, s1)?.readiness).toBeUndefined();

        // Also verify SQLite reopen through a fresh coordinator rejects delayedB.
        if (kind === 'sqlite') {
          const reopened = new SqliteStore(h.dbPath);
          try {
            const persisted = reopened.getSharedSession(tenant, s1);
            expect(persisted?.readiness).toBeUndefined();
            expect(persisted?.readinessBoundaryAtMs).toBe(t0 + 3_000);
            const reopenedServices = buildServices(
              {
                ...loadConfig({ AUTH_MODE: 'local' }),
                listenerProfile: 'shared',
                shared: {
                  collaborationId: 'collaboration',
                  keyId: 'test-key',
                  replayKey: Buffer.alloc(32, 7),
                  credentials: [
                    {
                      id: 'contributor',
                      audience: 'shared-v1',
                      tokenHash: digest(tokens.contributor),
                      userId: 'user-a',
                      poolId: 'pool-a',
                      scopeIds: ['scope'],
                      permissions: ['contribute', 'plan'],
                      repositories: [{ installationId: '10', repositoryId: '20' }],
                      roles: ['planner', 'worker', 'reviewer'],
                      capabilities: ['typescript'],
                      workspaces: [workspace],
                      maxConcurrent: 2,
                      expiresAt: '2099-01-01T00:00:00.000Z',
                      revokedAt: null,
                    },
                  ],
                  verifyRepository: async (id) => id,
                },
              },
              reopened,
              new FakeClock(new Date(t4)),
              new FakeSpawner(),
              new FakeWaker(),
              new FakeThreadResolver(),
              new FakeProjectResolver(),
            );
            await expect(
              reopenedServices.shared!.execute('heartbeat', tokens.contributor, {
                ...envelope('hb-boundary-reopened-late-b'),
                scopeId: 'scope',
                sessionId: s1,
                generation: g1,
                activity: 'late-after-reopen',
                readiness: [delayedB],
              }),
            ).rejects.toMatchObject({ code: 'CONFLICT' });
          } finally {
            reopened.close();
          }
        }

        // Exact retry of withdraw-2 preserves idempotent response with no mutation.
        const retryW2 = await h.request('heartbeat', hbW2Payload, tokens.contributor);
        expect(retryW2.status).toBe(200);
        expect('readiness' in retryW2.body).toBe(false);

        // Fresh recovery probe at +4s succeeds, and verbatim keep-alive succeeds,
        // while a late never-seen check probed at +2s (<= boundary +3s) still fails closed.
        const freshC = taglessOffer(t4, t4, 'probe:boundary:c-fresh');
        const recoverC = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-recover-c'),
          scopeId: 'scope',
          sessionId: s1,
          generation: g1,
          activity: 'recover-c',
          readiness: [freshC],
        });
        expect(recoverC.isError).toBe(false);
        expect(recoverC.body.readiness).toEqual([freshC]);

        const keepAliveC = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-keepalive-c'),
          scopeId: 'scope',
          sessionId: s1,
          generation: g1,
          activity: 'keepalive-c',
          readiness: [freshC],
        });
        expect(keepAliveC.isError).toBe(false);
        expect(keepAliveC.body.readiness).toEqual([freshC]);

        const lateNeverSeen = makeOffer(t4, {
          checkId: checkB,
          profileVersion: pinB.profileVersion,
          profileDigest: pinB.profileDigest,
          inputsDigest: pinB.inputsDigest,
          requiredCapabilities: ['typescript'],
          probedAt: new Date(delayedBTime).toISOString(),
          expiresAt: new Date(t4 + 120_000).toISOString(),
          probeDigest: digest('probe:boundary:never-seen-late'),
        });
        const lateCheckB = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-late-checkb'),
          scopeId: 'scope',
          sessionId: s1,
          generation: g1,
          activity: 'late-checkb',
          readiness: [freshC, lateNeverSeen],
        });
        expect(lateCheckB.isError).toBe(true);
        expect(lateCheckB.body.code).toBe('CONFLICT');
        expect(h.store.getSharedSession(tenant, s1)?.readiness).toEqual([freshC]);

        // Variant 2: new-boot HTTP registration with [] at +5s rejects delayed pre-restart probe (+4.5s).
        h.clock.advanceMs(1_000); // now +5s
        const t5 = h.clock.now().getTime();
        const regEmptyRestart = await h.request(
          'host_register',
          {
            ...registerInput('reg-boundary-empty-restart'),
            bootId: 'boot-boundary-2',
            roles: ['worker'],
            capabilities: [],
            readiness: [],
          },
          tokens.contributor,
        );
        expect(regEmptyRestart.status).toBe(200);
        const s2 = String(regEmptyRestart.body.sessionId);
        const g2 = Number(regEmptyRestart.body.generation);

        h.clock.advanceMs(1_000); // now +6s
        const t6 = h.clock.now().getTime();
        const preRestartB = taglessOffer(t6, t5 - 500, 'probe:boundary:pre-restart-b');
        const badPreRestart = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-pre-restart-b'),
          scopeId: 'scope',
          sessionId: s2,
          generation: g2,
          activity: 'pre-restart',
          readiness: [preRestartB],
        });
        expect(badPreRestart.isError).toBe(true);
        expect(badPreRestart.body.code).toBe('CONFLICT');

        const freshAfterEmptyRestart = taglessOffer(t6, t6, 'probe:boundary:post-empty-restart');
        const okAfterEmptyRestart = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-post-empty-restart'),
          scopeId: 'scope',
          sessionId: s2,
          generation: g2,
          activity: 'post-restart',
          readiness: [freshAfterEmptyRestart],
        });
        expect(okAfterEmptyRestart.isError).toBe(false);
        expect(okAfterEmptyRestart.body.readiness).toEqual([freshAfterEmptyRestart]);

        // Variant 3: start a fresh hostId with [], negative heartbeat at +1s, then delayed first-ever probe fails closed.
        const tV3Start = h.clock.now().getTime();
        const regV3 = await h.request(
          'host_register',
          {
            ...registerInput('reg-boundary-v3'),
            hostId: 'host-v3',
            agentId: 'agent-v3',
            bootId: 'boot-v3-1',
            roles: ['worker'],
            capabilities: [],
            readiness: [],
          },
          tokens.contributor,
        );
        expect(regV3.status).toBe(200);
        const s3 = String(regV3.body.sessionId);
        const g3 = Number(regV3.body.generation);

        const delayedV3Time = tV3Start + 500;
        h.clock.advanceMs(1_000); // now +1s
        const hbV3Neg = await h.request(
          'heartbeat',
          {
            ...envelope('hb-boundary-v3-neg'),
            scopeId: 'scope',
            sessionId: s3,
            generation: g3,
            activity: 'negative',
            readiness: [],
          },
          tokens.contributor,
        );
        expect(hbV3Neg.status).toBe(200);

        h.clock.advanceMs(1_000); // now +2s
        const tV3After = h.clock.now().getTime();
        const delayedFirstOffer = taglessOffer(
          tV3After,
          delayedV3Time,
          'probe:boundary:v3-delayed-first',
        );
        const badFirst = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-v3-bad-first'),
          scopeId: 'scope',
          sessionId: s3,
          generation: g3,
          activity: 'late-first',
          readiness: [delayedFirstOffer],
        });
        expect(badFirst.isError).toBe(true);
        expect(badFirst.body.code).toBe('CONFLICT');
        expect(h.store.getSharedSession(tenant, s3)?.readiness).toBeUndefined();

        const freshV3Offer = taglessOffer(tV3After, tV3After, 'probe:boundary:v3-fresh');
        const okV3 = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-v3-ok'),
          scopeId: 'scope',
          sessionId: s3,
          generation: g3,
          activity: 'fresh-v3',
          readiness: [freshV3Offer],
        });
        expect(okV3.isError).toBe(false);
        expect(okV3.body.readiness).toEqual([freshV3Offer]);

        // Variant 4: new-boot registration omitting readiness after active offers rejects delayed pre-restart probe.
        h.clock.advanceMs(1_000);
        const tV4Restart = h.clock.now().getTime();
        const regV4Omit = await h.request(
          'host_register',
          {
            ...registerInput('reg-boundary-v4-omit'),
            hostId: 'host-v3',
            agentId: 'agent-v3',
            bootId: 'boot-v3-2',
            roles: ['worker'],
            capabilities: [],
          },
          tokens.contributor,
        );
        expect(regV4Omit.status).toBe(200);
        const s4 = String(regV4Omit.body.sessionId);
        const g4 = Number(regV4Omit.body.generation);

        h.clock.advanceMs(1_000);
        const tV4After = h.clock.now().getTime();
        const badV4Tagless = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('hb-boundary-v4-bad-tagless'),
          scopeId: 'scope',
          sessionId: s4,
          generation: g4,
          activity: 'late-v4-tagless',
          readiness: [taglessOffer(tV4After, tV4Restart - 100, 'probe:boundary:v4-pre-restart')],
        });
        expect(badV4Tagless.isError).toBe(true);
        expect(badV4Tagless.body.code).toBe('CONFLICT');
      } finally {
        await h.close();
      }
    });

    it('rejects delayed pre-boundary multi-profile offers after repeated partial omission, never-seen check, and non-empty restart', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        const mcpClient = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });

        const offerFor = (
          kindName: 'a' | 'b' | 'tagless',
          nowMs: number,
          probedAtMs: number,
          seed: string,
        ) => {
          const meta =
            kindName === 'a'
              ? { checkId: checkA, pin: pinA, caps: ['typescript'] }
              : kindName === 'b'
                ? { checkId: checkB, pin: pinB, caps: ['typescript'] }
                : { checkId: checkTagless, pin: pinTagless, caps: [] as string[] };
          return makeOffer(nowMs, {
            checkId: meta.checkId,
            profileVersion: meta.pin.profileVersion,
            profileDigest: meta.pin.profileDigest,
            inputsDigest: meta.pin.inputsDigest,
            requiredCapabilities: meta.caps,
            probedAt: new Date(probedAtMs).toISOString(),
            expiresAt: new Date(nowMs + 120_000).toISOString(),
            probeDigest: digest(seed),
          });
        };

        const assertPersistedReadiness = (
          sessionId: string,
          expected: Record<string, unknown>[],
        ) => {
          expect(h.store.getSharedSession(tenant, sessionId)?.readiness).toEqual(expected);
          if (kind === 'sqlite') {
            const reopened = new SqliteStore(h.dbPath);
            try {
              expect(reopened.getSharedSession(tenant, sessionId)?.readiness).toEqual(expected);
            } finally {
              reopened.close();
            }
          }
        };

        // (a) Repeated partial omission: [A0, B0] at t0 -> [B0] at +1s -> delayed [A2, B0] -> [B0] at +3s -> deliver [A2, B0] via MCP at +4s.
        const t0 = h.clock.now().getTime();
        const a0 = offerFor('a', t0, t0 - 1_000, 'mp:a0');
        const b0 = offerFor('b', t0, t0 - 1_000, 'mp:b0');
        const regA = await h.request(
          'host_register',
          {
            ...registerInput('mp-reg-a'),
            hostId: 'host-mp-a',
            agentId: 'agent-mp-a',
            bootId: 'boot-mp-a',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [a0, b0],
          },
          tokens.contributor,
        );
        expect(regA.status).toBe(200);
        const sA = String(regA.body.sessionId);
        const gA = Number(regA.body.generation);

        h.clock.advanceMs(1_000);
        const hbDropA1 = await h.request(
          'heartbeat',
          {
            ...envelope('mp-hb-a-drop-1'),
            scopeId: 'scope',
            sessionId: sA,
            generation: gA,
            activity: 'drop-a-1',
            readiness: [b0],
          },
          tokens.contributor,
        );
        expect(hbDropA1.status).toBe(200);
        expect(hbDropA1.body.readiness).toEqual([b0]);

        const delayedA2 = offerFor('a', t0 + 2_000, t0 + 2_000, 'mp:a2-delayed');

        h.clock.advanceMs(2_000);
        const hbDropA2 = await h.request(
          'heartbeat',
          {
            ...envelope('mp-hb-a-drop-2'),
            scopeId: 'scope',
            sessionId: sA,
            generation: gA,
            activity: 'drop-a-2',
            readiness: [b0],
          },
          tokens.contributor,
        );
        expect(hbDropA2.status).toBe(200);
        expect(hbDropA2.body.readiness).toEqual([b0]);

        h.clock.advanceMs(1_000);
        const tA4 = h.clock.now().getTime();
        const stalePartial = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-a-stale'),
          scopeId: 'scope',
          sessionId: sA,
          generation: gA,
          activity: 'stale-partial',
          readiness: [delayedA2, b0],
        });
        expect(stalePartial.isError).toBe(true);
        expect(stalePartial.body.code).toBe('CONFLICT');
        assertPersistedReadiness(sA, [b0]);

        const freshA4 = offerFor('a', tA4, tA4, 'mp:a4-fresh');
        const recoveredA = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-a-fresh'),
          scopeId: 'scope',
          sessionId: sA,
          generation: gA,
          activity: 'fresh-a',
          readiness: [freshA4, b0],
        });
        expect(recoveredA.isError).toBe(false);
        expect(recoveredA.body.readiness).toEqual([freshA4, b0]);
        assertPersistedReadiness(sA, [freshA4, b0]);

        // (b) First appearance of never-seen check A after non-empty [B0] snapshot at +3s.
        const tB0 = h.clock.now().getTime();
        const bOnly0 = offerFor('b', tB0, tB0 - 1_000, 'mp:b-only-0');
        const regB = await h.request(
          'host_register',
          {
            ...registerInput('mp-reg-b'),
            hostId: 'host-mp-b',
            agentId: 'agent-mp-b',
            bootId: 'boot-mp-b',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [bOnly0],
          },
          tokens.contributor,
        );
        expect(regB.status).toBe(200);
        const sB = String(regB.body.sessionId);
        const gB = Number(regB.body.generation);

        const delayedNeverSeenA = offerFor('a', tB0 + 2_000, tB0 + 2_000, 'mp:never-seen-a2');

        h.clock.advanceMs(3_000);
        const hbBKeep = await h.request(
          'heartbeat',
          {
            ...envelope('mp-hb-b-keep'),
            scopeId: 'scope',
            sessionId: sB,
            generation: gB,
            activity: 'keep-b',
            readiness: [bOnly0],
          },
          tokens.contributor,
        );
        expect(hbBKeep.status).toBe(200);
        expect(hbBKeep.body.readiness).toEqual([bOnly0]);

        h.clock.advanceMs(1_000);
        const tB4 = h.clock.now().getTime();
        const staleNeverSeen = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-b-stale-a'),
          scopeId: 'scope',
          sessionId: sB,
          generation: gB,
          activity: 'stale-never-seen-a',
          readiness: [delayedNeverSeenA, bOnly0],
        });
        expect(staleNeverSeen.isError).toBe(true);
        expect(staleNeverSeen.body.code).toBe('CONFLICT');
        assertPersistedReadiness(sB, [bOnly0]);

        const freshNeverSeenA4 = offerFor('a', tB4, tB4, 'mp:never-seen-a4-fresh');
        const okNeverSeen = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-b-fresh-a'),
          scopeId: 'scope',
          sessionId: sB,
          generation: gB,
          activity: 'fresh-never-seen-a',
          readiness: [freshNeverSeenA4, bOnly0],
        });
        expect(okNeverSeen.isError).toBe(false);
        expect(okNeverSeen.body.readiness).toEqual([freshNeverSeenA4, bOnly0]);
        assertPersistedReadiness(sB, [freshNeverSeenA4, bOnly0]);

        // (c) Non-empty restart: gen 0 [A0, B0] -> restart gen 1 at +3s with [fresh B3] -> pre-restart [A2, B3] (and never-seen tagless at +2s) -> CONFLICT.
        const tC0 = h.clock.now().getTime();
        const cA0 = offerFor('a', tC0, tC0 - 1_000, 'mp:c-a0');
        const cB0 = offerFor('b', tC0, tC0 - 1_000, 'mp:c-b0');
        const regC0 = await h.request(
          'host_register',
          {
            ...registerInput('mp-reg-c0'),
            hostId: 'host-mp-c',
            agentId: 'agent-mp-c',
            bootId: 'boot-mp-c-0',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [cA0, cB0],
          },
          tokens.contributor,
        );
        expect(regC0.status).toBe(200);
        expect(Number(regC0.body.generation)).toBe(0);

        const preRestartA2 = offerFor('a', tC0 + 2_000, tC0 + 2_000, 'mp:c-a2-pre');
        const preRestartTagless2 = offerFor(
          'tagless',
          tC0 + 2_000,
          tC0 + 2_000,
          'mp:c-tagless-pre',
        );

        h.clock.advanceMs(3_000);
        const tC3 = h.clock.now().getTime();
        const cB3 = offerFor('b', tC3, tC3, 'mp:c-b3-fresh');
        const regC1 = await h.request(
          'host_register',
          {
            ...registerInput('mp-reg-c1'),
            hostId: 'host-mp-c',
            agentId: 'agent-mp-c',
            bootId: 'boot-mp-c-1',
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [cB3],
          },
          tokens.contributor,
        );
        expect(regC1.status).toBe(200);
        const sC1 = String(regC1.body.sessionId);
        const gC1 = Number(regC1.body.generation);
        expect(gC1).toBe(1);
        expect(regC1.body.readiness).toEqual([cB3]);

        h.clock.advanceMs(1_000);
        const tC4 = h.clock.now().getTime();
        const staleRestartA = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-c1-stale-a'),
          scopeId: 'scope',
          sessionId: sC1,
          generation: gC1,
          activity: 'stale-restart-a',
          readiness: [preRestartA2, cB3],
        });
        expect(staleRestartA.isError).toBe(true);
        expect(staleRestartA.body.code).toBe('CONFLICT');
        assertPersistedReadiness(sC1, [cB3]);

        const staleRestartTagless = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-c1-stale-tagless'),
          scopeId: 'scope',
          sessionId: sC1,
          generation: gC1,
          activity: 'stale-restart-tagless',
          readiness: [preRestartTagless2, cB3],
        });
        expect(staleRestartTagless.isError).toBe(true);
        expect(staleRestartTagless.body.code).toBe('CONFLICT');
        assertPersistedReadiness(sC1, [cB3]);

        const freshC4 = offerFor('a', tC4, tC4, 'mp:c-a4-fresh');
        const recoveredC = await mcpResult(mcpClient, 'heartbeat', {
          ...envelope('mp-hb-c1-fresh'),
          scopeId: 'scope',
          sessionId: sC1,
          generation: gC1,
          activity: 'fresh-restart-a',
          readiness: [freshC4, cB3],
        });
        expect(recoveredC.isError).toBe(false);
        expect(recoveredC.body.readiness).toEqual([freshC4, cB3]);
        assertPersistedReadiness(sC1, [freshC4, cB3]);
      } finally {
        await h.close();
      }
    });

    it.each(['absent', 'empty'] as const)(
      'fails closed on nonempty offers when verificationPolicy is %s while keeping missing and empty legacy reports valid',
      async (policy) => {
        const h = await sharedHarness(kind);
        try {
          await setupScopeAndGrant(h, { policy, roles: ['worker'], capabilities: ['typescript'] });
          const mcpClient = await h.mcp({
            tenantId: 'default',
            actorId: null,
            sharedBearer: tokens.contributor,
          });
          const nowMs = h.clock.now().getTime();

          // Legacy omitted readiness and explicit [] remain valid.
          const legacyHttp = await h.request(
            'host_register',
            {
              ...registerInput(`reg-legacy-${policy}`),
              roles: ['worker'],
              capabilities: ['typescript'],
            },
            tokens.contributor,
          );
          expect(legacyHttp.status).toBe(200);
          expect('readiness' in legacyHttp.body).toBe(false);

          const sessionId = String(legacyHttp.body.sessionId);
          const generation = Number(legacyHttp.body.generation);
          const emptyHbMcp = await mcpResult(mcpClient, 'heartbeat', {
            ...envelope(`hb-empty-${policy}`),
            scopeId: 'scope',
            sessionId,
            generation,
            activity: 'idle',
            readiness: [],
          });
          expect(emptyHbMcp.isError).toBe(false);
          expect('readiness' in emptyHbMcp.body).toBe(false);

          // Nonempty unapproved offer fails closed over both HTTP and MCP.
          const offer = makeOffer(nowMs, { checkId: 'synthetic.unknown-check' });
          const badHttp = await h.request(
            'host_register',
            {
              ...registerInput(`reg-unapproved-http-${policy}`),
              roles: ['worker'],
              capabilities: ['typescript'],
              readiness: [offer],
            },
            tokens.contributor,
          );
          expect(badHttp.status).toBe(403);
          expect(badHttp.body.code).toBe('FORBIDDEN');

          const badMcp = await mcpResult(mcpClient, 'heartbeat', {
            ...envelope(`hb-unapproved-mcp-${policy}`),
            scopeId: 'scope',
            sessionId,
            generation,
            activity: 'attempt',
            readiness: [offer],
          });
          expect(badMcp.isError).toBe(true);
          expect(badMcp.body.code).toBe('FORBIDDEN');

          // Whitespace/newline profileVersion fails closed as BAD_REQUEST even when policy is empty.
          const malformedHttp = await h.request(
            'host_register',
            {
              ...registerInput(`reg-badver-http-${policy}`),
              roles: ['worker'],
              capabilities: ['typescript'],
              readiness: [makeOffer(nowMs, { profileVersion: '1.0.0\nbad' })],
            },
            tokens.contributor,
          );
          expect(malformedHttp.status).toBe(400);
          expect(malformedHttp.body.code).toBe('BAD_REQUEST');

          const malformedMcp = await mcpResult(mcpClient, 'heartbeat', {
            ...envelope(`hb-badver-mcp-${policy}`),
            scopeId: 'scope',
            sessionId,
            generation,
            activity: 'badver',
            readiness: [makeOffer(nowMs, { profileVersion: '1.0.0 alpha' })],
          });
          expect(malformedMcp.isError).toBe(true);
          expect(malformedMcp.body.code).toBe('BAD_REQUEST');
        } finally {
          await h.close();
        }
      },
    );

    it('accepts approved tagless profiles with requiredCapabilities [] over HTTP and MCP while enforcing pinned tags', async () => {
      const h = await sharedHarness(kind);
      try {
        await setupScopeAndGrant(h, { roles: ['worker'], capabilities: ['typescript'] });
        const mcpClient = await h.mcp({
          tenantId: 'default',
          actorId: null,
          sharedBearer: tokens.contributor,
        });
        const nowMs = h.clock.now().getTime();
        const taglessOffer = makeOffer(nowMs, {
          checkId: checkTagless,
          profileVersion: pinTagless.profileVersion,
          profileDigest: pinTagless.profileDigest,
          inputsDigest: pinTagless.inputsDigest,
          requiredCapabilities: [],
          probeDigest: digest('probe:tagless:1'),
        });

        const regHttp = await h.request(
          'host_register',
          {
            ...registerInput('reg-tagless-http'),
            roles: ['worker'],
            capabilities: [],
            readiness: [taglessOffer],
          },
          tokens.contributor,
        );
        expect(regHttp.status).toBe(200);
        expect(regHttp.body.readiness).toEqual([taglessOffer]);

        h.clock.advanceMs(2_000);
        const tTaglessMcp = h.clock.now().getTime();
        const regMcp = await mcpResult(mcpClient, 'host_register', {
          ...registerInput('reg-tagless-mcp'),
          bootId: 'boot-tagless-mcp',
          roles: ['worker'],
          capabilities: [],
          readiness: [
            makeOffer(tTaglessMcp, {
              checkId: checkTagless,
              profileVersion: pinTagless.profileVersion,
              profileDigest: pinTagless.profileDigest,
              inputsDigest: pinTagless.inputsDigest,
              requiredCapabilities: [],
              probeDigest: digest('probe:tagless:2'),
            }),
          ],
        });
        expect(regMcp.isError).toBe(false);
        expect(regMcp.body.readiness).toHaveLength(1);

        // A pin requiring ['typescript'] must still reject requiredCapabilities: [].
        const missingTagHttp = await h.request(
          'host_register',
          {
            ...registerInput('reg-missing-pinned-tag'),
            roles: ['worker'],
            capabilities: ['typescript'],
            readiness: [makeOffer(nowMs, { requiredCapabilities: [] })],
          },
          tokens.contributor,
        );
        expect(missingTagHttp.status).toBe(403);
        expect(missingTagHttp.body.code).toBe('FORBIDDEN');

        const missingTagMcp = await mcpResult(mcpClient, 'host_register', {
          ...registerInput('reg-missing-pinned-tag-mcp'),
          roles: ['worker'],
          capabilities: ['typescript'],
          readiness: [makeOffer(nowMs, { requiredCapabilities: [] })],
        });
        expect(missingTagMcp.isError).toBe(true);
        expect(missingTagMcp.body.code).toBe('FORBIDDEN');
      } finally {
        await h.close();
      }
    });
  },
);
