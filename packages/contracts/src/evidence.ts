import { z } from 'zod';
export const gitProviderSchema = z.enum(['github', 'gitee']);
export const repositorySchema = z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200)
  .refine(value => value.split('/').every(part => part !== '.' && part !== '..'))
  .transform(value => value.toLowerCase());
export const artifactQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.uuid().optional(),
  pending: z.enum(['true','false']).optional().transform(value => value === 'true'),
}).strict();
export const claimArtifactSchema = z.object({ memberId: z.uuid() }).strict();
export type GitProvider = z.infer<typeof gitProviderSchema>;
export interface GitSourceInfo { readonly provider: GitProvider; readonly repository: string; readonly project: string; readonly configured: boolean; readonly orgId: string }
export interface GitArtifactInput {
  readonly kind: 'commit' | 'pr'; readonly ref: string; readonly url: string; readonly title: string;
  readonly occurredAt: string; readonly authorEmail: string | null; readonly authorAccount: string | null;
}
export type ArtifactKind='commit'|'pr'|'collection'|'report'|'publish';
export interface ExternalArtifactInput { readonly kind: ArtifactKind; readonly ref:string; readonly title:string; readonly url:string; readonly occurredAt:string; readonly authorEmail:string|null; readonly authorAccount:string|null }
export interface EvidenceLink { readonly id: string; readonly kind: ArtifactKind; readonly ref: string; readonly title: string; readonly url: string }
export interface TaskEvidence { readonly commits: number; readonly pullRequests: number; readonly items: readonly EvidenceLink[] }
export interface ArtifactView extends EvidenceLink {
  readonly occurredAt: string; readonly authorEmail: string | null; readonly authorAccount: string | null;
  readonly member: { readonly id: string; readonly name: string } | null;
}
