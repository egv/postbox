import type {
  NormalizedProfileInputValue,
  ProfileExpectedEvidence,
  ProfileNetworkMode,
  ProfileResourceBounds,
} from '../../src/adapters/verification-profiles';
import type { VerificationCheckInput, VerificationCheckResult } from '../../src/domain/shared';
import type {
  ClassifiedVerificationObservation,
  VerificationOutcome,
  VerificationReason,
} from '../../src/domain/verification';

export type GoWorkspaceMode = 'off' | 'approved_file';

export type GoCachePolicyMode = 'trusted_shared_unset' | 'isolated_verifier_persistent';

export interface GoModuleWorkspaceConfig {
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly approvedModuleRoots: readonly string[];
  readonly approvedWorkspaceFiles?: readonly string[];
}

export interface ResolveGoModuleRootOptions {
  readonly repoRoot?: string;
}

export interface ResolvedGoModuleWorkspace {
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly goModPath: string;
  readonly goSumPath: string;
  readonly goWorkSumPath?: string;
}

export interface GoCachePolicyConfig {
  readonly mode: GoCachePolicyMode;
  readonly verifierCacheDir?: string;
  readonly approvedVerifierCacheDirs?: readonly string[];
  readonly goCacheEnv?: string;
  readonly hostCacheRoots?: readonly string[];
  readonly scratchRoots?: readonly string[];
  readonly checkoutRoots?: readonly string[];
  readonly untrustedBoundary?: boolean;
}

export interface ValidatedGoCachePolicy {
  readonly mode: GoCachePolicyMode;
  readonly goCacheEnv: string | undefined;
  readonly verifierCacheDir?: string;
  readonly isSharedTrusted: boolean;
}

export interface GoToolchainConfig {
  readonly goVersion: string;
  readonly goos: string;
  readonly goarch: string;
  readonly cgoRequired: boolean;
  readonly buildTags: readonly string[];
  readonly extraFlags: readonly string[];
  readonly cachePolicy: GoCachePolicyConfig;
}

export interface GoModuleDigestInputs {
  readonly goMod: string;
  readonly goSum?: string;
  readonly goWork?: string;
  readonly goWorkSum?: string;
  readonly preparedDepsMetadata?: Readonly<Record<string, NormalizedProfileInputValue>>;
}

export interface GoModuleDigests {
  readonly goModDigest: string;
  readonly goSumDigest?: string;
  readonly goWorkDigest?: string;
  readonly goWorkSumDigest?: string;
  readonly preparedDepsDigest?: string;
  readonly combinedDigest: string;
}

export interface GoToolExitStatus {
  readonly tool: string;
  readonly exitCode: number;
  readonly signal?: string | null;
  readonly timedOut?: boolean;
}

export interface GoCaseCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface GoEvidencePayload {
  readonly schemaVersion: 'go-evidence/v1';
  readonly toolchainVersion: string;
  readonly goos: string;
  readonly goarch: string;
  readonly cgoRequired: boolean;
  readonly buildTags: readonly string[];
  readonly extraFlags: readonly string[];
  readonly moduleRoot: string;
  readonly workspaceMode: GoWorkspaceMode;
  readonly workspaceFile?: string;
  readonly moduleDigests: GoModuleDigests;
  readonly selectedPackages: readonly string[];
  readonly selectedCases: readonly string[];
  readonly fixtureVersions: Readonly<Record<string, string>>;
  readonly counts: GoCaseCounts;
  readonly toolExits: readonly GoToolExitStatus[];
  readonly validatorExits: readonly GoToolExitStatus[];
}

export interface GoProfileManifestParams {
  readonly checkId: string;
  readonly profileVersion: string;
  readonly requiredCapabilities: readonly string[];
  readonly resourceBounds: ProfileResourceBounds;
  readonly network: ProfileNetworkMode;
  readonly sandboxBoundary: string;
  readonly expectedEvidence: readonly ProfileExpectedEvidence[];
  readonly probeRef: string;
  readonly executorRef: string;
  readonly moduleConfig: GoModuleWorkspaceConfig;
  readonly toolchain: GoToolchainConfig;
  readonly moduleDigests?: GoModuleDigests;
  readonly selectedPackages?: readonly string[];
  readonly selectedCases?: readonly string[];
  readonly fixtureVersions?: Readonly<Record<string, string>>;
  readonly extraInputs?: Readonly<Record<string, NormalizedProfileInputValue>>;
}

export interface GoVerificationObservationInput {
  readonly checkInput: VerificationCheckInput;
  readonly outcome: VerificationOutcome;
  readonly reason: VerificationReason;
  readonly trusted: boolean;
  readonly evidence: GoEvidencePayload;
  readonly requireValidatorExits?: boolean;
  readonly note?: unknown;
}

export interface GoVerificationResultBundle {
  readonly result: VerificationCheckResult;
  readonly evidenceDigest: string;
  readonly evidence: GoEvidencePayload;
  readonly classification: ClassifiedVerificationObservation;
}
