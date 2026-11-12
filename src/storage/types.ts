import type { FileIdentity, WorkspaceIdentity } from './filesystem';

export interface StorageWorkspace {
  hostId: string;
  environmentId: string;
  path: string;
}
export type StorageWorkspaceResolver = (threadId: string) => Promise<StorageWorkspace>;

export interface StoragePool {
  id: string;
  tenantId: string;
  hostId: string;
  workspace: WorkspaceIdentity;
  kind: 'go-build-cache';
  relativeName: string;
  ownerNonce: string;
  state: 'allocating' | 'ready';
  identity?: FileIdentity;
  createdAt: string;
  lastUsedAt: string;
}
export interface StorageLease {
  id: string;
  poolId: string;
  tenantId: string;
  runId: string;
  actorId: string;
  memberId: string;
  threadId: string;
  environment: StorageWorkspace;
  createdAt: string;
  expiresAt: string;
  releasedAt: string | null;
  processProof: 'unverified';
}
export interface StoragePin {
  id: string;
  poolId: string;
  tenantId: string;
  runId: string;
  actorId: string;
  reference: string;
  reason: string;
  createdAt: string;
}
export interface StorageRequest {
  key: string;
  tenantId: string;
  actorId: string;
  operation: 'acquire' | 'release' | 'pin';
  payload: string;
  poolId?: string;
  state: 'pending' | 'complete';
  result?: unknown;
}
export interface GeneratedStorageRegistry {
  revision: number;
  rootPath: string;
  hostId: string;
  ownerNonce: string;
  rootIdentity?: FileIdentity;
  pools: StoragePool[];
  leases: StorageLease[];
  pins: StoragePin[];
  requests: StorageRequest[];
}
export interface StorageAcquire {
  runId: string;
  memberId?: string;
  kind: 'go-build-cache';
  key: string;
  expectedRevision: number;
}
export interface StorageRelease {
  leaseId: string;
  key: string;
  expectedRevision: number;
}
export interface StoragePinInput {
  poolId: string;
  runId: string;
  reference: string;
  reason: string;
  key: string;
  expectedRevision: number;
}
export interface StorageAcquisition {
  pool: StoragePool & { path: string };
  lease: StorageLease;
  registryRevision: number;
  environment: { GOCACHE: string };
}
export interface StorageReleaseResult {
  lease: StorageLease;
  registryRevision: number;
}
export interface StoragePinResult {
  pin: StoragePin;
  registryRevision: number;
}
