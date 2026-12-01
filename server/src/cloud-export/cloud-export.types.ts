/** C1 云端导出：数据记录类型（与 prisma/migrations 的表一一对应）。 */

export type CloudJobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'reconciling' | 'cancelled';

export interface CloudProjectRecord {
  id: string;
  ownerId: string;
  name: string;
  storeId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CloudSnapshotRecord {
  id: string;
  projectId: string;
  ownerId: string;
  projectRevision: number;
  specDigest: string;
  sourceKind: string;
  storeId: string;
  storeEnvironment: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface CloudJobRecord {
  id: string;
  projectId: string;
  snapshotId: string;
  ownerId: string;
  commandId: string;
  specDigest: string;
  state: CloudJobState;
  progressStage: string | null;
  progressPercent: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CloudArtifactRecord {
  id: string;
  jobId: string;
  projectId: string;
  ownerId: string;
  specDigest: string;
  storeId: string;
  storeConfigVersion: number;
  catalogVersion: number;
  treeSha256: string;
  zipSha256: string;
  bytes: number;
  fileCount: number;
  storageKind: string;
  storageKey: string;
  state: string;
  createdAt: Date;
}

export interface CloudAssetRecord {
  id: string;
  projectId: string;
  ownerId: string;
  kind: string;
  sha256: string;
  bytes: number;
  mimeType: string;
  storageKey: string;
  createdAt: Date;
}

export interface CreateJobInput {
  id: string;
  projectId: string;
  snapshotId: string;
  ownerId: string;
  commandId: string;
  specDigest: string;
  createdAt: Date;
}

export interface CreateSnapshotInput {
  id: string;
  projectId: string;
  ownerId: string;
  projectRevision: number;
  specDigest: string;
  sourceKind: string;
  storeId: string;
  storeEnvironment: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export interface CompleteJobInput {
  artifact: CloudArtifactRecord;
  attempt: number;
  leaseOwner: string;
}
