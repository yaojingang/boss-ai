import { z } from 'zod';

export const WEB_RELEASE_STATUSES = ['staged', 'active', 'archived'] as const;
export type WebReleaseStatus = (typeof WEB_RELEASE_STATUSES)[number];

export const WEB_RELEASE_NO_RE = /^WEB-(?:[0-9]{8}-[0-9]{6}-[a-f0-9]{4,8}|LEGACY-[a-f0-9]{8})$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,64}$/;
export const PAGE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const webManifestFileSchema = z.object({
  path: z.string().min(1).max(255),
  sha256: z.string().regex(SHA256_RE),
  size: z.number().int().min(0).max(5 * 1024 * 1024),
}).strict();

export const webManifestSchema = z.object({
  files: z.array(webManifestFileSchema).min(1).max(500),
}).strict();

export const prepareWebReleaseSchema = z.object({
  manifest: webManifestSchema,
  note: z.string().trim().max(200).default(''),
  gitCommit: z.string().trim().max(64).regex(/^[a-fA-F0-9]{0,64}$/).default(''),
  gitBranch: z.string().trim().max(120).default(''),
  affectedPages: z.array(z.string().regex(PAGE_SLUG_RE)).max(32).default([]),
  idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_RE).optional(),
}).strict();

export const commitWebReleaseSchema = z.object({
  uploadId: z.string().trim().regex(/^[A-Za-z0-9_-]{16,96}$/),
  promote: z.boolean().default(false),
  idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_RE).optional(),
}).strict();

export const promoteWebReleaseSchema = z.object({
  idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_RE).optional(),
}).strict();

export const rollbackWebReleaseSchema = z.object({
  releaseId: z.union([z.literal('builtin'), z.uuid(), z.string().regex(WEB_RELEASE_NO_RE)]).optional(),
  idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_RE).optional(),
}).strict();

export const pruneWebReleasesSchema = z.object({
  keep: z.number().int().min(3).max(100).default(10),
  dryRun: z.boolean().default(false),
}).strict();

export const webReleaseDiffQuerySchema = z.object({
  from: z.union([z.literal('builtin'), z.uuid(), z.string().regex(WEB_RELEASE_NO_RE)]),
  to: z.union([z.literal('builtin'), z.uuid(), z.string().regex(WEB_RELEASE_NO_RE)]),
}).strict();

export type WebManifestFile = z.infer<typeof webManifestFileSchema>;
export type WebReleaseManifest = z.infer<typeof webManifestSchema>;
export type PrepareWebReleaseInput = z.infer<typeof prepareWebReleaseSchema>;
export type CommitWebReleaseInput = z.infer<typeof commitWebReleaseSchema>;
export type PromoteWebReleaseInput = z.infer<typeof promoteWebReleaseSchema>;
export type RollbackWebReleaseInput = z.infer<typeof rollbackWebReleaseSchema>;
export type PruneWebReleasesInput = z.infer<typeof pruneWebReleasesSchema>;

export interface WebReleaseActorRef {
  readonly id: string;
  readonly name: string;
}

export interface WebReleaseView {
  readonly id: string;
  readonly releaseNo: string;
  readonly status: WebReleaseStatus;
  readonly sha256: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly note: string;
  readonly gitCommit: string;
  readonly gitBranch: string;
  readonly affectedPages: readonly string[];
  readonly active: boolean;
  readonly publishedBy: WebReleaseActorRef | null;
  readonly promotedBy: WebReleaseActorRef | null;
  readonly promotedAt: string | null;
  readonly createdAt: string;
}

export interface WebReleaseDetailView extends WebReleaseView {
  readonly manifest: WebReleaseManifest;
}

export interface WebReleasesListView {
  readonly enabled: boolean;
  readonly effectiveSource: 'live' | 'builtin';
  readonly activeReleaseId: string | null;
  readonly activeReleaseNo: string | null;
  readonly items: readonly WebReleaseView[];
}

export interface WebReleaseStatusView {
  readonly enabled: boolean;
  readonly effectiveSource: 'live' | 'builtin';
  readonly activeReleaseId: string | null;
  readonly activeReleaseNo: string | null;
  readonly activeSha256: string | null;
  readonly activeGitCommit: string | null;
  readonly activeNote: string | null;
  readonly adminPath: string;
  readonly serverAppVersion: string;
  readonly serverRevision: string;
  readonly schemaVersion: string;
}

export interface PrepareWebReleaseResult {
  readonly uploadId: string;
  readonly expiresIn: number;
  readonly missingShas: readonly string[];
  readonly reusedCount: number;
  readonly missingBytes: number;
  readonly totalBytes: number;
  readonly fileCount: number;
  readonly maxChunkBytes: number;
  readonly schemaVersion: string;
}

export interface PreviewTokenResult {
  readonly releaseId: string;
  readonly releaseNo: string;
  readonly token: string;
  readonly previewPath: string;
  readonly expiresIn: number;
}

export interface WebReleaseDiffEntry {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'removed';
  readonly fromSize: number | null;
  readonly toSize: number | null;
  readonly fromSha256: string | null;
  readonly toSha256: string | null;
}

export interface WebReleaseDiffView {
  readonly from: string;
  readonly to: string;
  readonly addedCount: number;
  readonly modifiedCount: number;
  readonly removedCount: number;
  readonly unchangedCount: number;
  readonly deltaBytes: number;
  readonly entries: readonly WebReleaseDiffEntry[];
}

export interface PruneWebReleasesResult {
  readonly dryRun: boolean;
  readonly keep: number;
  readonly removedReleaseNos: readonly string[];
  readonly removedBlobCount: number;
  readonly removedAssetCount: number;
  readonly reclaimedBytes: number;
}
