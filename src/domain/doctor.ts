import { createHash } from 'node:crypto';

export const ALL_DOCTOR_SCOPES = ['sqlite', 'repo', 'host', 'pool'] as const;
export type DoctorScope = (typeof ALL_DOCTOR_SCOPES)[number];
export type DoctorSeverity = 'info' | 'warning' | 'error';
export type DoctorReportStatus = 'clean' | 'findings' | 'blocked';
export type DrainAction = 'arm' | 'resume' | 'status';

export type ContextToolName = 'git' | 'gh' | 'rg' | 'ast-grep';

export interface ContextToolStatus {
  name: ContextToolName;
  required: boolean;
  available: boolean;
  executablePath: string | null;
}

export interface DoctorFinding {
  id: string;
  code: string;
  scope: DoctorScope;
  severity: DoctorSeverity;
  title: string;
  observed: string;
  expected: string;
  impact: string;
  repairable: boolean;
  repairCommand: string | null;
}

export interface DrainStatus {
  draining: boolean;
  armedAt: string | null;
  reason: string | null;
  upgradeReady: boolean;
  activeRuns: number;
  activeMembers: number;
  spawningMembers: number;
}

export interface ProcessMemorySummary {
  rssBytes: number;
  heapTotalBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  availableHostMb: number;
}

export interface DoctorReport {
  reportId: string;
  generatedAt: string;
  revision: number;
  status: DoctorReportStatus;
  upgradeReady: boolean;
  drain: DrainStatus;
  contextTools: ContextToolStatus[];
  processMemory?: ProcessMemorySummary | null;
  findings: DoctorFinding[];
}

export interface DoctorRepairResult {
  applied: boolean;
  findingId: string;
  newRevision: number;
}

/** Hash a JSON-serializable snapshot. Callers order any unordered row collections. */
export function computeDoctorRevision(snapshot: unknown): number {
  const canonical = JSON.stringify(snapshot, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return Object.fromEntries(entries);
  });
  const digest = createHash('sha256')
    .update(canonical ?? 'undefined')
    .digest();
  return Number(digest.readBigUInt64BE() >> 12n) + 1;
}

export function deriveDoctorReportStatus(
  findings: readonly Pick<DoctorFinding, 'severity'>[],
  blocked = false,
): DoctorReportStatus {
  if (blocked) return 'blocked';
  return findings.some(({ severity }) => severity !== 'info') ? 'findings' : 'clean';
}

const exitCodes = { clean: 0, findings: 1, blocked: 2, error: 3 } as const;

export function doctorExitCode(status: DoctorReportStatus | 'error'): 0 | 1 | 2 | 3 {
  return exitCodes[status];
}
