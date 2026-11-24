import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { conforms } from '../contracts/validation';
import {
  ConsultationConfigSchema,
  PrepareConsultationSchema,
  Pass1Schema,
  FollowupSchema,
  SynthesisSchema,
  SynthesisResultSchema,
  ChallengeClaimsSchema,
  ChallengePacketSchema,
  NextPassSchema,
  NextPassResultSchema,
  type Selection,
  type PrepareConsultation,
  type ConsultationConfig,
} from '../../specs/031-advisor-council/schemas';
import { PostboxError } from './errors';

export const CONSULTATION_UNSUPPORTED =
  'SDK 0.6.132 has no public session-wide enforced analysis-only policy for provider tools, filesystem writes, crew mutation and peer contact. No advisor was launched.';
export const ANALYSIS_GUARDRAIL =
  'This is analysis only. Do NOT edit, create, or delete any files. Do NOT write code or mutate git/crew state.';
export function invalidConsultation(): never {
  throw new PostboxError('INVALID_BODY', 'invalid consultation input');
}
export function checked<T extends TSchema>(schema: T, value: unknown, maxBytes = 32768): Static<T> {
  try {
    const encoded = JSON.stringify(value);
    if (
      typeof encoded !== 'string' ||
      Buffer.byteLength(encoded, 'utf8') > maxBytes ||
      !conforms(schema, value)
    )
      return invalidConsultation();
    return structuredClone(value) as Static<T>;
  } catch (err) {
    if (err instanceof PostboxError) throw err;
    return invalidConsultation();
  }
}
export function validateConsultationConfig(value: unknown): ConsultationConfig {
  const config = checked(ConsultationConfigSchema, value, 256 * 1024);
  for (const key of [config.advisor, ...(config.council ?? [])])
    if (key !== undefined && !Object.hasOwn(config.advisors, key)) invalidConsultation();
  return config;
}
/** Private facts are for pure preflight only. No public route accepts this catalog.
 * Sources attest the adapter's metadata; they are not engine-verified evidence. */
export interface CatalogFact {
  provider: string;
  model: string;
  reasoningLevel: string;
  available: boolean;
  availabilitySource: string;
  family: string | null;
  vendor: string | null;
  lineageSource: string | null;
  reasoningRank?: number;
  reasoningSource?: string;
}
export interface CallerLineage {
  family: string;
  vendor: string;
  source: string;
}
const rosterRequest = Type.Pick(PrepareConsultationSchema, ['mode', 'count', 'profiles']);
export function selectAdvisors(
  request: Pick<PrepareConsultation, 'mode' | 'count' | 'profiles'>,
  input?: ConsultationConfig,
  catalog: CatalogFact[] = [],
  caller?: CallerLineage,
): Selection {
  checked(rosterRequest, request);
  const config = input ? validateConsultationConfig(input) : { advisors: {} };
  const callerFamily =
    caller?.source.trim() && caller.family.trim() && caller.vendor.trim() ? caller.family : null;
  const callerVendor = callerFamily ? caller!.vendor : null;
  const diagnostics: string[] = [];
  if (!callerFamily)
    diagnostics.push('Caller model family/vendor unknown; contrast is unverified.');
  const preset =
    request.mode === 'advisor' ? (config.advisor ? [config.advisor] : undefined) : config.council;
  const keys = request.profiles ?? preset;
  const desiredCount = keys?.length ?? request.count ?? (request.mode === 'advisor' ? 1 : 3);
  if (
    (keys && request.count !== undefined && request.count !== keys.length) ||
    (request.mode === 'advisor' && desiredCount !== 1)
  )
    invalidConsultation();
  if (request.mode === 'council' && desiredCount === 1)
    diagnostics.push('Council has one requested seat: explicitly degraded consultation.');
  type Snapshot = Selection['profiles'][number];
  const snapshots = new Map<string, { snapshot: Snapshot; rank: number; group: number }>();
  for (const [key, profile] of Object.entries(config.advisors)) {
    const facts = catalog.filter(
      (x) =>
        x.provider === profile.provider &&
        x.model === profile.model &&
        x.reasoningLevel === profile.reasoningLevel,
    );
    // Ambiguous or missing source facts cannot manufacture availability/lineage.
    const fact = facts.length === 1 && facts[0]!.availabilitySource.trim() ? facts[0] : undefined;
    const availability = fact ? (fact.available ? 'available' : 'unavailable') : 'unknown';
    const lineage = fact?.lineageSource?.trim() && fact.family?.trim() && fact.vendor?.trim();
    const family = lineage ? fact!.family : null;
    const vendor = lineage ? fact!.vendor : null;
    const contrast =
      !!callerFamily && !!family && family !== callerFamily && !!vendor && vendor !== callerVendor;
    const rankVerified =
      !!fact?.reasoningSource?.trim() &&
      Number.isInteger(fact.reasoningRank) &&
      fact.reasoningRank! >= 0 &&
      fact.reasoningRank! <= 100;
    const rank = rankVerified ? fact!.reasoningRank! : 0;
    const snapshot: Snapshot = {
      key,
      profile: structuredClone(profile),
      provenance: request.profiles ? 'explicit' : preset ? 'configured' : 'contrast',
      availability,
      family,
      vendor,
      metadataSources: fact
        ? [
            fact.availabilitySource,
            ...(lineage ? [fact.lineageSource!] : []),
            ...(rankVerified ? [fact.reasoningSource!] : []),
          ]
        : [],
    };
    snapshots.set(key, {
      snapshot,
      rank,
      group: availability === 'available' ? (contrast ? 0 : 1) : 2,
    });
  }
  let profiles: Snapshot[];
  if (keys)
    profiles = keys.map((key) => {
      const item = snapshots.get(key);
      if (!item) return invalidConsultation();
      return item.snapshot;
    });
  else
    profiles = [...snapshots.values()]
      .sort(
        (a, b) =>
          a.group - b.group ||
          b.rank - a.rank ||
          (a.snapshot.key < b.snapshot.key ? -1 : a.snapshot.key > b.snapshot.key ? 1 : 0),
      )
      .slice(0, desiredCount)
      .map((x) => x.snapshot);
  for (const item of profiles) {
    if (item.availability !== 'available')
      diagnostics.push(
        `${item.key}: availability ${item.availability}; no available seat credited.`,
      );
    if (!item.family || !callerFamily)
      diagnostics.push(`${item.key}: family/vendor contrast unknown.`);
    else if (item.family === callerFamily || item.vendor === callerVendor)
      diagnostics.push(`${item.key}: no verified family AND vendor contrast; degraded selection.`);
  }
  const roster = profiles.filter((x) => x.availability === 'available');
  if (roster.length < desiredCount)
    diagnostics.push(
      `Missing ${desiredCount - roster.length} verified available seat(s) of ${desiredCount}; no silent substitution.`,
    );
  return structuredClone({
    desiredCount,
    profiles,
    roster,
    callerFamily,
    callerVendor,
    diagnostics,
  });
}
export function makePacket(value: PrepareConsultation): string {
  const request = checked(PrepareConsultationSchema, value);
  const packet = [
    ANALYSIS_GUARDRAIL,
    'Do NOT contact peers, delegate work, or invoke mutation tools. This prompt is behavioral guidance, NOT an enforced read-only capability. Consult the preparation capability before dispatch.',
    'Fresh problem brief only. Source identities are caller attestations; paths and skill references have not been read or verified by Postbox.',
    JSON.stringify({
      question: request.question,
      scope: request.scope,
      options: request.options,
      ruleOuts: request.ruleOuts,
      sources: request.sources,
      skills: request.skills ?? [],
    }),
    'Return one bounded JSON Pass1 analysis with exactly this schema. verified assumptions are your assertions, not engine verification:',
    JSON.stringify(Pass1Schema),
  ].join('\n\n');
  if (Buffer.byteLength(packet, 'utf8') > 65536) invalidConsultation();
  return packet;
}
export function validatePass1(value: unknown): Static<typeof Pass1Schema> {
  return checked(Pass1Schema, value);
}
function claimsChecked(value: unknown) {
  const claims = checked(ChallengeClaimsSchema, value);
  if (new Set(claims.map((x) => x.claimId)).size !== claims.length) invalidConsultation();
  for (const claim of claims)
    if (!claim.conflictingSources.length && !claim.missingProof.trim()) invalidConsultation();
  return claims;
}
export function buildChallengePacket(
  pass: number,
  value: unknown,
): Static<typeof ChallengePacketSchema> {
  const claims = claimsChecked(value);
  return checked(ChallengePacketSchema, {
    pass,
    claims,
    provenance: 'supervisor-curated-unverified',
    instruction:
      'Respond only to these supervisor-curated anonymized claims using responses:[{claimId,disposition:accept|reject|refine|owner-decision,reason,sources:string[]}], recommendationChanged:{changed:boolean,reason}, outOfScopeFindings:string[]. No peer contact. Redaction and citations are supervisor assertions, not verified by the engine. ' +
      ANALYSIS_GUARDRAIL,
  });
}
export function validateFollowup(
  value: unknown,
  claimInput: unknown,
): Static<typeof FollowupSchema> {
  const claims = claimsChecked(claimInput);
  const result = checked(FollowupSchema, value);
  const ids = result.responses.map((x) => x.claimId);
  if (
    new Set(ids).size !== ids.length ||
    ids.length !== claims.length ||
    claims.some((x) => !ids.includes(x.claimId))
  )
    invalidConsultation();
  return result;
}
export function nextPass(value: unknown): Static<typeof NextPassResultSchema> {
  const input = checked(NextPassSchema, value);
  const max = input.maxPasses ?? 2;
  if (input.pass > max) invalidConsultation();
  const more = input.materialDispute && input.pass < max;
  return checked(NextPassResultSchema, {
    action: more ? 'next-pass' : 'finish',
    nextPass: more ? input.pass + 1 : null,
    ownerDecisionRequired: input.materialDispute && !more,
    reason: input.reason,
    sources: input.sources,
  });
}
export function validateSynthesis(value: unknown): Static<typeof SynthesisResultSchema> {
  const input = checked(SynthesisSchema, value);
  const ids = [...input.acceptedClaims, ...input.rejectedClaims].map((x) => x.claimId);
  if (new Set(ids).size !== ids.length) invalidConsultation();
  return checked(
    SynthesisResultSchema,
    {
      ...input,
      actualRoster: [],
      executionVerified: false,
      provenance: 'caller-supplied-analysis',
    },
    65536,
  );
}

export interface ConsultationRecord {
  canonicalRepoPath?: string;
  engineHostId?: string;
  tenantId: string;
  actorId: string;
  key: string;
  fingerprint: string;
  cancelFingerprint?: string;
  view: import('../../specs/031-advisor-council/schemas').Preparation;
}
