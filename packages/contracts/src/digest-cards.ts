import { z } from 'zod';
import type { Todo } from './tasks.js';

export const digestCardValueSchema = z.object({
  kind: z.literal('digest'),
  action: z.enum(['confirm', 'edit', 'save', 'cancel']),
  outboxId: z.uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type DigestCardValue = z.infer<typeof digestCardValueSchema>;
export interface DigestCardSnapshot {
  readonly revision: string;
  readonly status: 'draft' | 'confirmed';
  readonly hasPrivate: boolean;
  readonly todo: Todo;
}
export interface DigestCardResult {
  readonly snapshot: DigestCardSnapshot;
  readonly mode: 'view' | 'edit';
  readonly toast: { readonly type: 'success' | 'info' | 'warning'; readonly content: string };
}
