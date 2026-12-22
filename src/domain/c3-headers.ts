import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { PostboxError } from './errors';
import { canonicalCrewPayload } from '../store/store';

const SHA256_DIGEST_RE = /^[a-f0-9]{64}$/;

export const POSTBOX_C3_WORK_CHECKS_PREFIX = 'POSTBOX_C3_WORK_CHECKS:';
export const POSTBOX_C3_WORK_CHECKS_Z_PREFIX = 'POSTBOX_C3_WORK_CHECKS_Z:';

export interface C3WorkPathRule {
  readonly paths: readonly string[];
  readonly checkIds: readonly string[];
}

export interface C3WorkChecksContext {
  readonly checkIds: readonly string[];
  readonly policyDigest: string;
  readonly pathRules?: readonly C3WorkPathRule[];
}

function hexToB64u(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64url');
}

function b64uToHex(b64u: string): string | null {
  if (typeof b64u !== 'string' || b64u.length === 0) return null;
  if (/^[a-f0-9]{64}$/.test(b64u)) return b64u;
  const buf = Buffer.from(b64u, 'base64url');
  if (buf.length !== 32 || buf.toString('base64url') !== b64u) return null;
  return buf.toString('hex');
}

export const MAX_C3_HEADER_CONTEXT_BYTES = 8192;
export const MAX_C3_HEADER_RAW_BYTES = 131_072;

function firstHeaderLine(context: string): string {
  const newline = context.indexOf('\n');
  return newline === -1 ? context : context.slice(0, newline);
}

function fitsC3HeaderBudget(line: string, maxLen: number): boolean {
  return line.length + 2 <= maxLen && Buffer.byteLength(line + '\n\n', 'utf8') <= maxLen;
}

export function hasC3WorkChecksHeader(context: string): boolean {
  if (typeof context !== 'string') return false;
  const line = firstHeaderLine(context);
  return (
    line.startsWith(POSTBOX_C3_WORK_CHECKS_PREFIX) ||
    line.startsWith(POSTBOX_C3_WORK_CHECKS_Z_PREFIX)
  );
}

export function hasC3ResumeHeader(context: string): boolean {
  if (typeof context !== 'string') return false;
  const line = firstHeaderLine(context);
  return line.startsWith(POSTBOX_C3_RESUME_PREFIX) || line.startsWith(POSTBOX_C3_RESUME_Z_PREFIX);
}

function encodeBoundedHeader(
  prefix: string,
  zPrefix: string,
  payload: unknown,
  maxLen = MAX_C3_HEADER_CONTEXT_BYTES,
): string {
  const json = JSON.stringify(payload);
  const jsonBuf = Buffer.from(json, 'utf8');
  if (jsonBuf.length > MAX_C3_HEADER_RAW_BYTES) {
    throw new PostboxError('INTERNAL', 'C3 header context exceeds maximum decompressed size');
  }
  const plain = prefix + json;
  if (fitsC3HeaderBudget(plain, maxLen)) return plain;
  const compressed = zPrefix + deflateRawSync(jsonBuf, { level: 9 }).toString('base64url');
  if (fitsC3HeaderBudget(compressed, maxLen)) return compressed;
  throw new PostboxError('INTERNAL', 'C3 header context exceeds maximum length');
}

function decodeBoundedHeader(context: string, prefix: string, zPrefix: string): unknown {
  if (typeof context !== 'string') return null;
  const firstLine = firstHeaderLine(context);
  if (
    firstLine.length > MAX_C3_HEADER_CONTEXT_BYTES ||
    Buffer.byteLength(firstLine, 'utf8') > MAX_C3_HEADER_CONTEXT_BYTES
  ) {
    return null;
  }
  let rawJson: string;
  if (firstLine.startsWith(prefix)) {
    rawJson = firstLine.slice(prefix.length);
  } else if (firstLine.startsWith(zPrefix)) {
    const b64 = firstLine.slice(zPrefix.length);
    if (b64.length === 0 || !/^[A-Za-z0-9_-]+$/.test(b64)) return null;
    try {
      rawJson = inflateRawSync(Buffer.from(b64, 'base64url'), {
        maxOutputLength: MAX_C3_HEADER_RAW_BYTES,
      }).toString('utf8');
    } catch {
      return null;
    }
  } else {
    return null;
  }
  try {
    return JSON.parse(rawJson);
  } catch {
    return null;
  }
}

export function encodeC3WorkChecksHeader(ctx: C3WorkChecksContext): string {
  const pathRules =
    ctx.pathRules && ctx.pathRules.length > 0
      ? ctx.pathRules.map((r) => ({
          paths: [...r.paths],
          checkIds: [...new Set(r.checkIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        }))
      : undefined;
  const payload: C3WorkChecksContext = {
    checkIds: [...new Set(ctx.checkIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    policyDigest: ctx.policyDigest,
    ...(pathRules ? { pathRules } : {}),
  };
  const encoded = encodeBoundedHeader(
    POSTBOX_C3_WORK_CHECKS_PREFIX,
    POSTBOX_C3_WORK_CHECKS_Z_PREFIX,
    payload,
  );
  const decoded = parseC3WorkChecksContext(encoded);
  if (!decoded || canonicalCrewPayload(decoded) !== canonicalCrewPayload(payload)) {
    throw new PostboxError('INTERNAL', 'C3 work checks header failed round-trip validation');
  }
  return encoded;
}

const C3_WORK_ALLOWED_KEYS = new Set(['checkIds', 'policyDigest', 'pathRules']);
const C3_WORK_PATH_RULE_ALLOWED_KEYS = new Set(['paths', 'checkIds']);

export function parseC3WorkChecksContext(context: string): C3WorkChecksContext | null {
  const parsed = decodeBoundedHeader(
    context,
    POSTBOX_C3_WORK_CHECKS_PREFIX,
    POSTBOX_C3_WORK_CHECKS_Z_PREFIX,
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!Object.keys(obj).every((k) => C3_WORK_ALLOWED_KEYS.has(k))) return null;
  if (
    !Array.isArray(obj.checkIds) ||
    !obj.checkIds.every((x): x is string => typeof x === 'string' && x.length > 0) ||
    typeof obj.policyDigest !== 'string' ||
    !SHA256_DIGEST_RE.test(obj.policyDigest)
  ) {
    return null;
  }
  let pathRules: C3WorkPathRule[] | undefined;
  if (obj.pathRules !== undefined) {
    if (
      !Array.isArray(obj.pathRules) ||
      obj.pathRules.length === 0 ||
      !obj.pathRules.every((rule) => {
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
        const r = rule as Record<string, unknown>;
        if (!Object.keys(r).every((k) => C3_WORK_PATH_RULE_ALLOWED_KEYS.has(k))) return false;
        return (
          Array.isArray(r.paths) &&
          r.paths.length > 0 &&
          r.paths.every((x): x is string => typeof x === 'string' && x.length > 0) &&
          Array.isArray(r.checkIds) &&
          r.checkIds.length > 0 &&
          r.checkIds.every((x): x is string => typeof x === 'string' && x.length > 0)
        );
      })
    ) {
      return null;
    }
    pathRules = (obj.pathRules as Array<{ paths: string[]; checkIds: string[] }>).map((r) => ({
      paths: [...r.paths],
      checkIds: [...new Set(r.checkIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    }));
  }
  if (obj.checkIds.length === 0 && (!pathRules || pathRules.length === 0)) {
    return null;
  }
  return {
    checkIds: [...new Set(obj.checkIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    policyDigest: obj.policyDigest,
    ...(pathRules && pathRules.length > 0 ? { pathRules } : {}),
  };
}

export const POSTBOX_C3_RESUME_PREFIX = 'POSTBOX_C3_RESUME:';
export const POSTBOX_C3_RESUME_Z_PREFIX = 'POSTBOX_C3_RESUME_Z:';

export interface C3AcceptedCheckProof {
  readonly checkId: string;
  readonly jobId: string;
  readonly generation: number;
  readonly evidenceRef: string;
  readonly evidenceDigest: string;
}

export interface C3ResumeContext {
  readonly waitingCandidateId: string;
  readonly originalAssignmentId: string;
  readonly resumeState: 'checks_passed' | 'checks_failed';
  readonly baseSha: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly sourceDigest: string;
  readonly policyDigest: string;
  readonly requiredChecks: readonly string[];
  readonly requiredChecksDigest: string;
  readonly verificationJobIds: readonly string[];
  readonly failedJobIds?: readonly string[];
  readonly acceptedCheckProofs?: readonly C3AcceptedCheckProof[];
}

function isUniqueNonEmptyStringList(values: readonly string[]): boolean {
  return (
    values.length > 0 &&
    values.every((value) => typeof value === 'string' && value.length > 0) &&
    new Set(values).size === values.length
  );
}

function isValidC3AcceptedProofEntry(proof: C3AcceptedCheckProof): boolean {
  return (
    typeof proof.checkId === 'string' &&
    proof.checkId.length > 0 &&
    typeof proof.jobId === 'string' &&
    SHA256_DIGEST_RE.test(proof.jobId) &&
    typeof proof.generation === 'number' &&
    Number.isSafeInteger(proof.generation) &&
    proof.generation >= 1 &&
    typeof proof.evidenceRef === 'string' &&
    proof.evidenceRef.length > 0 &&
    typeof proof.evidenceDigest === 'string' &&
    SHA256_DIGEST_RE.test(proof.evidenceDigest)
  );
}

export function hasValidC3ResumeSemantics(
  ctx: C3ResumeContext,
  options: { readonly requireProofsForPass?: boolean } = {},
): boolean {
  if (
    !isUniqueNonEmptyStringList(ctx.requiredChecks) ||
    !isUniqueNonEmptyStringList(ctx.verificationJobIds)
  ) {
    return false;
  }
  const checkSet = new Set(ctx.requiredChecks);
  const jobSet = new Set(ctx.verificationJobIds);
  const proofs = ctx.acceptedCheckProofs;
  if (ctx.resumeState === 'checks_passed') {
    if (ctx.failedJobIds !== undefined) return false;
    if (ctx.requiredChecks.length !== ctx.verificationJobIds.length) return false;
    if (proofs === undefined) return !options.requireProofsForPass;
    if (
      !Array.isArray(proofs) ||
      proofs.length !== ctx.requiredChecks.length ||
      proofs.length !== ctx.verificationJobIds.length
    ) {
      return false;
    }
    const seenChecks = new Set<string>();
    const seenJobs = new Set<string>();
    for (const proof of proofs) {
      if (
        !isValidC3AcceptedProofEntry(proof) ||
        !checkSet.has(proof.checkId) ||
        !jobSet.has(proof.jobId) ||
        seenChecks.has(proof.checkId) ||
        seenJobs.has(proof.jobId)
      ) {
        return false;
      }
      seenChecks.add(proof.checkId);
      seenJobs.add(proof.jobId);
    }
    return seenChecks.size === checkSet.size && seenJobs.size === jobSet.size;
  }
  if (ctx.resumeState === 'checks_failed') {
    if (
      ctx.failedJobIds === undefined ||
      !Array.isArray(ctx.failedJobIds) ||
      !isUniqueNonEmptyStringList(ctx.failedJobIds) ||
      !ctx.failedJobIds.every((id) => jobSet.has(id))
    ) {
      return false;
    }
    const failedSet = new Set(ctx.failedJobIds);
    if (proofs !== undefined) {
      if (!Array.isArray(proofs) || proofs.length === 0) return false;
      const seenChecks = new Set<string>();
      const seenJobs = new Set<string>();
      for (const proof of proofs) {
        if (
          !isValidC3AcceptedProofEntry(proof) ||
          !checkSet.has(proof.checkId) ||
          !jobSet.has(proof.jobId) ||
          failedSet.has(proof.jobId) ||
          seenChecks.has(proof.checkId) ||
          seenJobs.has(proof.jobId)
        ) {
          return false;
        }
        seenChecks.add(proof.checkId);
        seenJobs.add(proof.jobId);
      }
    }
    return true;
  }
  return false;
}

export function encodeC3ResumeHeader(ctx: C3ResumeContext): string {
  const proofs = ctx.acceptedCheckProofs;
  const isCompactProofs =
    ctx.resumeState === 'checks_passed' &&
    ctx.failedJobIds === undefined &&
    proofs !== undefined &&
    SHA256_DIGEST_RE.test(ctx.sourceDigest) &&
    SHA256_DIGEST_RE.test(ctx.policyDigest) &&
    SHA256_DIGEST_RE.test(ctx.requiredChecksDigest) &&
    proofs.length === ctx.requiredChecks.length &&
    proofs.length === ctx.verificationJobIds.length &&
    new Set(proofs.map((p) => p.checkId)).size === ctx.requiredChecks.length &&
    ctx.requiredChecks.every((id) => proofs.some((p) => p.checkId === id)) &&
    new Set(proofs.map((p) => p.jobId)).size === ctx.verificationJobIds.length &&
    ctx.verificationJobIds.every((id) => proofs.some((p) => p.jobId === id)) &&
    proofs.every((p) => SHA256_DIGEST_RE.test(p.jobId) && SHA256_DIGEST_RE.test(p.evidenceDigest));
  const encoded =
    isCompactProofs && proofs
      ? (() => {
          const sorted = [...proofs].sort((a, b) =>
            a.checkId < b.checkId ? -1 : a.checkId > b.checkId ? 1 : 0,
          );
          const compact = {
            v: 2,
            w: ctx.waitingCandidateId,
            a: ctx.originalAssignmentId,
            s: ctx.resumeState === 'checks_passed' ? 1 : 0,
            b: ctx.baseSha,
            c: ctx.commitSha,
            t: ctx.treeSha,
            sd: hexToB64u(ctx.sourceDigest),
            pd: hexToB64u(ctx.policyDigest),
            rd: hexToB64u(ctx.requiredChecksDigest),
            p: sorted.map((pr) => {
              const canonicalRef = `vjob-evidence:${pr.jobId}:g${pr.generation}:${pr.evidenceDigest}`;
              const jB64 = hexToB64u(pr.jobId);
              const eB64 = hexToB64u(pr.evidenceDigest);
              return pr.evidenceRef === canonicalRef
                ? [pr.checkId, jB64, pr.generation, eB64]
                : [pr.checkId, jB64, pr.generation, eB64, pr.evidenceRef];
            }),
          };
          return encodeBoundedHeader(POSTBOX_C3_RESUME_PREFIX, POSTBOX_C3_RESUME_Z_PREFIX, compact);
        })()
      : encodeBoundedHeader(POSTBOX_C3_RESUME_PREFIX, POSTBOX_C3_RESUME_Z_PREFIX, ctx);
  const decoded = parseC3ResumeContext(encoded);
  const normalizeResume = (r: C3ResumeContext) => ({
    waitingCandidateId: r.waitingCandidateId,
    originalAssignmentId: r.originalAssignmentId,
    resumeState: r.resumeState,
    baseSha: r.baseSha,
    commitSha: r.commitSha,
    treeSha: r.treeSha,
    sourceDigest: r.sourceDigest,
    policyDigest: r.policyDigest,
    requiredChecks: [...r.requiredChecks].sort(),
    requiredChecksDigest: r.requiredChecksDigest,
    verificationJobIds: [...r.verificationJobIds].sort(),
    ...(r.failedJobIds?.length ? { failedJobIds: [...r.failedJobIds].sort() } : {}),
    ...(r.acceptedCheckProofs !== undefined
      ? {
          acceptedCheckProofs: [...r.acceptedCheckProofs].sort((a, b) =>
            a.checkId < b.checkId
              ? -1
              : a.checkId > b.checkId
                ? 1
                : a.jobId < b.jobId
                  ? -1
                  : a.jobId > b.jobId
                    ? 1
                    : 0,
          ),
        }
      : {}),
  });
  if (
    !decoded ||
    canonicalCrewPayload(normalizeResume(decoded)) !== canonicalCrewPayload(normalizeResume(ctx))
  ) {
    throw new PostboxError('INTERNAL', 'C3 resume header failed round-trip validation');
  }
  return encoded;
}

const C3_RESUME_V2_ALLOWED_KEYS = new Set([
  'v',
  'w',
  'a',
  's',
  'b',
  'c',
  't',
  'sd',
  'pd',
  'rd',
  'p',
  'f',
]);
const C3_RESUME_V1_ALLOWED_KEYS = new Set([
  'waitingCandidateId',
  'originalAssignmentId',
  'resumeState',
  'baseSha',
  'commitSha',
  'treeSha',
  'sourceDigest',
  'policyDigest',
  'requiredChecks',
  'requiredChecksDigest',
  'verificationJobIds',
  'failedJobIds',
  'acceptedCheckProofs',
]);
const C3_RESUME_PROOF_ALLOWED_KEYS = new Set([
  'checkId',
  'jobId',
  'generation',
  'evidenceRef',
  'evidenceDigest',
]);

export function parseC3ResumeContext(context: string): C3ResumeContext | null {
  const parsed = decodeBoundedHeader(context, POSTBOX_C3_RESUME_PREFIX, POSTBOX_C3_RESUME_Z_PREFIX);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v === 2) {
    if (!Object.keys(obj).every((k) => C3_RESUME_V2_ALLOWED_KEYS.has(k))) return null;
    const sd = typeof obj.sd === 'string' ? b64uToHex(obj.sd) : null;
    const pd = typeof obj.pd === 'string' ? b64uToHex(obj.pd) : null;
    const rd = typeof obj.rd === 'string' ? b64uToHex(obj.rd) : null;
    if (
      typeof obj.w !== 'string' ||
      obj.w.length === 0 ||
      typeof obj.a !== 'string' ||
      obj.a.length === 0 ||
      (obj.s !== 0 && obj.s !== 1) ||
      typeof obj.b !== 'string' ||
      obj.b.length === 0 ||
      typeof obj.c !== 'string' ||
      obj.c.length === 0 ||
      typeof obj.t !== 'string' ||
      obj.t.length === 0 ||
      !sd ||
      !pd ||
      !rd ||
      !Array.isArray(obj.p)
    ) {
      return null;
    }
    const acceptedCheckProofs: C3AcceptedCheckProof[] = [];
    for (const item of obj.p) {
      if (!Array.isArray(item) || (item.length !== 4 && item.length !== 5)) return null;
      const [checkId, jB64, gen, eB64, customRef] = item;
      const jobId = typeof jB64 === 'string' ? b64uToHex(jB64) : null;
      const evidenceDigest = typeof eB64 === 'string' ? b64uToHex(eB64) : null;
      if (
        typeof checkId !== 'string' ||
        checkId.length === 0 ||
        !jobId ||
        typeof gen !== 'number' ||
        !Number.isSafeInteger(gen) ||
        gen < 1 ||
        !evidenceDigest ||
        (customRef !== undefined && (typeof customRef !== 'string' || customRef.length === 0))
      ) {
        return null;
      }
      const evidenceRef =
        typeof customRef === 'string'
          ? customRef
          : `vjob-evidence:${jobId}:g${gen}:${evidenceDigest}`;
      acceptedCheckProofs.push({ checkId, jobId, generation: gen, evidenceRef, evidenceDigest });
    }
    // Compact V2 derives both requiredChecks and verificationJobIds strictly from p,
    // so only checks_passed with complete non-empty 1-to-1 proofs and no failed IDs is valid.
    if (obj.s !== 1 || obj.f !== undefined || acceptedCheckProofs.length === 0) {
      return null;
    }
    const result: C3ResumeContext = {
      waitingCandidateId: obj.w,
      originalAssignmentId: obj.a,
      resumeState: 'checks_passed',
      baseSha: obj.b,
      commitSha: obj.c,
      treeSha: obj.t,
      sourceDigest: sd,
      policyDigest: pd,
      requiredChecks: acceptedCheckProofs.map((p) => p.checkId),
      requiredChecksDigest: rd,
      verificationJobIds: acceptedCheckProofs.map((p) => p.jobId),
      acceptedCheckProofs,
    };
    return hasValidC3ResumeSemantics(result, { requireProofsForPass: true }) ? result : null;
  }
  if (!Object.keys(obj).every((k) => C3_RESUME_V1_ALLOWED_KEYS.has(k))) return null;
  const validProofs =
    obj.acceptedCheckProofs === undefined ||
    (Array.isArray(obj.acceptedCheckProofs) &&
      obj.acceptedCheckProofs.every((item): item is C3AcceptedCheckProof => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const p = item as Record<string, unknown>;
        if (!Object.keys(p).every((k) => C3_RESUME_PROOF_ALLOWED_KEYS.has(k))) return false;
        return (
          typeof p.checkId === 'string' &&
          p.checkId.length > 0 &&
          typeof p.jobId === 'string' &&
          SHA256_DIGEST_RE.test(p.jobId) &&
          typeof p.generation === 'number' &&
          Number.isSafeInteger(p.generation) &&
          p.generation >= 1 &&
          typeof p.evidenceRef === 'string' &&
          p.evidenceRef.length > 0 &&
          typeof p.evidenceDigest === 'string' &&
          SHA256_DIGEST_RE.test(p.evidenceDigest)
        );
      }));
  if (
    typeof obj.waitingCandidateId !== 'string' ||
    obj.waitingCandidateId.length === 0 ||
    typeof obj.originalAssignmentId !== 'string' ||
    obj.originalAssignmentId.length === 0 ||
    (obj.resumeState !== 'checks_passed' && obj.resumeState !== 'checks_failed') ||
    typeof obj.baseSha !== 'string' ||
    obj.baseSha.length === 0 ||
    typeof obj.commitSha !== 'string' ||
    obj.commitSha.length === 0 ||
    typeof obj.treeSha !== 'string' ||
    obj.treeSha.length === 0 ||
    typeof obj.sourceDigest !== 'string' ||
    obj.sourceDigest.length === 0 ||
    typeof obj.policyDigest !== 'string' ||
    obj.policyDigest.length === 0 ||
    !Array.isArray(obj.requiredChecks) ||
    obj.requiredChecks.length === 0 ||
    !obj.requiredChecks.every((x): x is string => typeof x === 'string' && x.length > 0) ||
    typeof obj.requiredChecksDigest !== 'string' ||
    obj.requiredChecksDigest.length === 0 ||
    !Array.isArray(obj.verificationJobIds) ||
    obj.verificationJobIds.length === 0 ||
    !obj.verificationJobIds.every((x): x is string => typeof x === 'string' && x.length > 0) ||
    (obj.failedJobIds !== undefined &&
      (!Array.isArray(obj.failedJobIds) ||
        !obj.failedJobIds.every((x): x is string => typeof x === 'string' && x.length > 0))) ||
    !validProofs
  ) {
    return null;
  }
  const result: C3ResumeContext = {
    waitingCandidateId: obj.waitingCandidateId,
    originalAssignmentId: obj.originalAssignmentId,
    resumeState: obj.resumeState,
    baseSha: obj.baseSha,
    commitSha: obj.commitSha,
    treeSha: obj.treeSha,
    sourceDigest: obj.sourceDigest,
    policyDigest: obj.policyDigest,
    requiredChecks: [...obj.requiredChecks],
    requiredChecksDigest: obj.requiredChecksDigest,
    verificationJobIds: [...obj.verificationJobIds],
    ...(Array.isArray(obj.failedJobIds) ? { failedJobIds: [...obj.failedJobIds] } : {}),
    ...(Array.isArray(obj.acceptedCheckProofs)
      ? {
          acceptedCheckProofs: (obj.acceptedCheckProofs as C3AcceptedCheckProof[]).map((p) => ({
            checkId: p.checkId,
            jobId: p.jobId,
            generation: p.generation,
            evidenceRef: p.evidenceRef,
            evidenceDigest: p.evidenceDigest,
          })),
        }
      : {}),
  };
  return hasValidC3ResumeSemantics(result, { requireProofsForPass: false }) ? result : null;
}
