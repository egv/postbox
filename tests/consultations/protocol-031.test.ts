import { expect, it } from 'vitest';
import {
  selectAdvisors,
  validatePass1,
  buildChallengePacket,
  validateFollowup,
  nextPass,
  validateSynthesis,
  makePacket,
} from '../../src/domain/consultation';
import type { CatalogFact } from '../../src/domain/consultation';
import { config } from './inputs';
const catalog: CatalogFact[] = [
  {
    provider: 'codex',
    model: 'opus[1m]',
    reasoningLevel: 'high',
    available: true,
    availabilitySource: 'fake:catalog',
    family: 'f1',
    vendor: 'v1',
    lineageSource: 'fake:lineage',
    reasoningRank: 90,
    reasoningSource: 'fake:rank',
  },
  {
    provider: 'pi',
    model: 'same-model',
    reasoningLevel: 'max',
    available: true,
    availabilitySource: 'fake:catalog',
    family: 'f2',
    vendor: 'v2',
    lineageSource: 'fake:lineage',
    reasoningRank: 80,
    reasoningSource: 'fake:rank',
  },
];
const caller = { family: 'f1', vendor: 'v1', source: 'fake:caller' };
it('explicit/preset seats win, count ambiguity rejects and unavailable seats never substitute', () => {
  expect(selectAdvisors({ mode: 'council' }, config, catalog, caller).desiredCount).toBe(2);
  expect(
    selectAdvisors({ mode: 'council', profiles: ['b', 'a'] }, config, catalog, caller).profiles.map(
      (x) => x.key,
    ),
  ).toEqual(['b', 'a']);
  expect(() => selectAdvisors({ mode: 'council', count: 4 }, config, catalog, caller)).toThrow();
  expect(() =>
    selectAdvisors({ mode: 'advisor', profiles: ['missing'] }, config, catalog, caller),
  ).toThrow();
  expect(selectAdvisors({ mode: 'advisor' }, config, [], caller).roster).toEqual([]);
});
it('contrast uses independently sourced family AND vendor, not provider name or reasoning token', () => {
  const plain = { advisors: config.advisors };
  expect(selectAdvisors({ mode: 'advisor' }, plain, catalog, caller).roster[0]?.key).toBe('b');
  const sameVendor = catalog.map((x) => ({ ...x, vendor: 'v1' }));
  const v = selectAdvisors({ mode: 'advisor' }, plain, sameVendor, caller);
  expect(v.roster[0]?.key).toBe('a');
  expect(v.diagnostics.join(' ')).toMatch(/contrast/);
  const unknown = selectAdvisors({ mode: 'advisor' }, plain, catalog);
  expect(unknown.callerFamily).toBeNull();
  expect(unknown.diagnostics.join(' ')).toMatch(/unknown/);
  const noLineage = catalog.map((x) => ({ ...x, lineageSource: null }));
  expect(
    selectAdvisors({ mode: 'advisor' }, plain, noLineage, caller).roster[0]?.family,
  ).toBeNull();
  expect(
    selectAdvisors(
      { mode: 'advisor' },
      plain,
      catalog.map((x) => ({ ...x, availabilitySource: '' })),
      caller,
    ).roster,
  ).toEqual([]);
});
it('one-seat fallback and empty production roster are explicit', () => {
  const v = selectAdvisors({ mode: 'council', count: 1 }, { advisors: config.advisors }, []);
  expect(v.desiredCount).toBe(1);
  expect(v.diagnostics.join(' ')).toMatch(/degraded/);
  expect(v.roster).toEqual([]);
  expect(selectAdvisors({ mode: 'council' }, undefined, []).diagnostics.join(' ')).toMatch(
    /missing/i,
  );
});
const pass1 = {
  recommendation: 'Use pinned proof',
  evidence: [{ claim: 'No native fence', sources: ['sdk:21208'] }],
  assumptions: [{ assumption: 'Snapshot current', status: 'unverified' }],
  risks: ['Writers'],
  confidence: { level: 'medium', reason: 'Static evidence' },
  challengeClaims: ['fence'],
  ownerDecisions: ['Host support'],
  changeMyMind: ['New SDK'],
};
const claims = [
  {
    claimId: 'c1',
    claim: 'SDK tool boundary',
    conflictingSources: ['sdk:21208'],
    missingProof: '',
    highImpactRisk: 'Writes',
  },
];
it('strict Pass1 bounds and unknown fields reject without mutating supplied analysis', () => {
  expect(validatePass1(pass1)).toEqual(pass1);
  for (const bad of [
    { ...pass1, challengeClaims: ['1', '2', '3', '4'] },
    { ...pass1, extra: 'peer essay' },
    { ...pass1, confidence: { level: 'certain', reason: 'why' } },
  ])
    expect(() => validatePass1(bad)).toThrow();
  expect(pass1.assumptions[0]?.status).toBe('unverified');
});
it('challenge packet contains only curated claims, bounded passes and required proof', () => {
  const v = buildChallengePacket(2, claims);
  expect(v).toMatchObject({ pass: 2, claims, provenance: 'supervisor-curated-unverified' });
  expect(JSON.stringify(v)).not.toContain('Use pinned proof');
  expect(() => buildChallengePacket(4, claims)).toThrow();
  expect(() => buildChallengePacket(2, [...claims, ...claims])).toThrow();
  expect(() =>
    buildChallengePacket(2, [{ ...claims[0]!, conflictingSources: [], missingProof: '' }]),
  ).toThrow();
  expect(() =>
    buildChallengePacket(
      2,
      Array.from({ length: 6 }, (_, i) => ({ ...claims[0]!, claimId: String(i) })),
    ),
  ).toThrow();
});
it('follow-up requires exact challenge coverage with no duplicate or unknown claimIds', () => {
  const v = {
    responses: [
      { claimId: 'c1', disposition: 'accept', reason: 'Source matches', sources: ['sdk:21208'] },
    ],
    recommendationChanged: { changed: false, reason: 'Same evidence' },
    outOfScopeFindings: [],
  };
  expect(validateFollowup(v, claims)).toEqual(v);
  for (const responses of [
    [],
    [...v.responses, ...v.responses],
    [{ ...v.responses[0]!, claimId: 'other' }],
  ])
    expect(() => validateFollowup({ ...v, responses }, claims)).toThrow();
});
it('converges after1, defaults to2 and hard-caps3 without granting retry authority', () => {
  const base = { reason: 'Cited disagreement', sources: ['file:12'] };
  expect(nextPass({ ...base, pass: 1, materialDispute: false })).toMatchObject({
    action: 'finish',
    nextPass: null,
    ownerDecisionRequired: false,
  });
  expect(nextPass({ ...base, pass: 1, materialDispute: true })).toMatchObject({
    action: 'next-pass',
    nextPass: 2,
  });
  expect(nextPass({ ...base, pass: 2, materialDispute: true })).toMatchObject({
    action: 'finish',
    nextPass: null,
    ownerDecisionRequired: true,
  });
  expect(nextPass({ ...base, pass: 3, maxPasses: 3, materialDispute: true }).nextPass).toBeNull();
  expect(() => nextPass({ ...base, pass: 4, maxPasses: 4, materialDispute: true })).toThrow();
  expect(() => nextPass({ ...base, pass: 3, materialDispute: true })).toThrow();
});
it('supplied identities never become actual participants and contradictory/uncited claims reject', () => {
  const input = {
    scope: 'S',
    question: 'Q',
    recommendation: 'R',
    rationale: 'Reason',
    acceptedClaims: [{ claimId: 'a', reason: 'cited', sources: ['file:1'] }],
    rejectedClaims: [],
    ownerDecisions: [],
    confidence: pass1.confidence,
    changeMyMind: [],
    suppliedRoster: [
      {
        profile: 'a',
        provider: 'codex',
        model: 'alleged',
        reasoningLevel: 'high',
        passes: [1],
        threadId: 'alleged-thread',
      },
    ],
  };
  expect(validateSynthesis(input)).toMatchObject({
    suppliedRoster: input.suppliedRoster,
    actualRoster: [],
    executionVerified: false,
    provenance: 'caller-supplied-analysis',
  });
  expect(() => validateSynthesis({ ...input, rejectedClaims: input.acceptedClaims })).toThrow();
  expect(() =>
    validateSynthesis({ ...input, acceptedClaims: [{ ...input.acceptedClaims[0]!, sources: [] }] }),
  ).toThrow();
});
it('problem packet keeps lenses separate and includes exact guardrail and structured Pass1', () => {
  const r = {
    key: 'p',
    repoPath: '/tmp',
    mode: 'advisor' as const,
    question: 'Q',
    scope: 'S',
    options: [],
    ruleOuts: [],
    sources: [{ path: '/no-read', identity: 'exact' }],
  };
  const packet = makePacket(r);
  expect(packet).toContain('Do NOT write code or mutate git/crew state.');
  expect(packet).toContain('challengeClaims');
  expect(packet).not.toContain('Inspect proof');
  expect(() =>
    makePacket({ ...r, options: Array.from({ length: 10 }, () => '\u0001'.repeat(4000)) }),
  ).toThrow();
});
