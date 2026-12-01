import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { redactSummary } from '../../contracts/src/collector.js';
import type { GitArtifactInput, GitProvider } from '../../contracts/src/evidence.js';
import { fail } from '../../iam/src/errors.js';
export interface GitWebhookBinding { readonly sourceId: string; readonly orgId: string; readonly secret: string }
export type GitWebhookRegistry = ReadonlyMap<string, GitWebhookBinding>;
const configSchema = z.array(z.object({ sourceId: z.uuid(), orgId: z.uuid(), secret: z.string().min(32).max(1024) }).strict()).max(200);
/** 签名密钥只存在于服务端环境；组织由已验证的绑定确定。 */
export function loadGitWebhooks(env: Readonly<Record<string,string | undefined>>): GitWebhookRegistry {
  if (!env.BOSS_GIT_WEBHOOKS) return new Map();
  try {
    const bindings = configSchema.parse(JSON.parse(env.BOSS_GIT_WEBHOOKS));
    const result = new Map(bindings.map(binding => [binding.sourceId,binding]));
    if (result.size !== bindings.length) throw new Error('DUPLICATE_SOURCE');
    return result;
  } catch { throw new Error('Invalid configuration: BOSS_GIT_WEBHOOKS'); }
}
const same = (actual: string, expected: string) => actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
export function verifyGitSignature(provider: GitProvider, secret: string, body: Buffer, headers: Readonly<Record<string, string | readonly string[] | undefined>>, now: Date): boolean {
  if (provider === 'github') {
    const signature = headers['x-hub-signature-256'];
    return typeof signature === 'string' && /^sha256=[0-9a-f]{64}$/.test(signature)
      && same(signature, 'sha256=' + createHmac('sha256',secret).update(body).digest('hex'));
  }
  const timestamp = headers['x-gitee-timestamp']; const token = headers['x-gitee-token'];
  if (typeof timestamp !== 'string' || !/^\d{13}$/.test(timestamp) || typeof token !== 'string' || Math.abs(now.getTime()-Number(timestamp)) > 3_600_000) return false;
  try {
    return same(decodeURIComponent(token), createHmac('sha256',secret).update(timestamp+'\n'+secret).digest('base64'));
  } catch { return false; }
}
const repository = z.object({ full_name: z.string().optional(), html_url: z.string().optional() });
const envelope = z.object({ repository });
const identity = z.object({ email: z.string().max(320).nullish(), id: z.union([z.string().regex(/^\d+$/).max(20), z.number().int().nonnegative().safe()]).optional() });
const time = z.iso.datetime({offset:true});
const pushSchema = z.object({ deleted: z.boolean().optional(), commits: z.array(z.object({
  id: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i), message: z.string().max(100_000), timestamp: time, author: identity,
})).max(2048) });
const prSchema = z.object({ action: z.string().optional(), pull_request: z.object({
  number: z.number().int().positive().safe(), title: z.string().max(10000), user: identity,
  created_at: time, merged_at: time.nullish(), updated_at: time.optional(), merged: z.boolean().optional(), state: z.string().optional(),
}) });
function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw fail('VALIDATION', result.error.issues.map(issue=>({path:issue.path.join('.'),message:issue.message})));
  return result.data;
}
/** 只提取标题、类型、时间与作者标识。路径、文件内容、完整提交正文与密码字段均舍弃。 */
export function parseGitPayload(source: { provider: GitProvider; repository: string }, event: string, body: unknown): GitArtifactInput[] {
  const data = parse(envelope,body);
  let repo = data.repository.full_name;
  if (source.provider === 'gitee') {
    try { const url = new URL(data.repository.html_url ?? ''); repo = url.hostname === 'gitee.com' ? url.pathname.replace(/^\/|\/$/g,'') : ''; }
    catch { throw fail('VALIDATION'); }
  }
  if (repo?.toLowerCase() !== source.repository) throw fail('NOT_FOUND');
  const origin = `https://${source.provider === 'github' ? 'github.com' : 'gitee.com'}/${source.repository}`;
  const email = (value: string | null | undefined) => z.email().safeParse(value).success ? value!.toLowerCase() : null;
  if (['push','Push Hook','push_hooks'].includes(event)) {
    const payload = parse(pushSchema,body);
    if (payload.deleted) return [];
    return payload.commits.map(commit=>({ kind:'commit', ref:commit.id.toLowerCase(), url:origin+'/commit/'+commit.id.toLowerCase(), title:redactSummary(commit.message.split(/\r?\n/)[0]) ?? 'Git 提交',
      occurredAt:new Date(commit.timestamp).toISOString(), authorEmail:email(commit.author.email), authorAccount:null }));
  }
  if (['pull_request','Merge Request Hook','merge_request_hooks'].includes(event)) {
    const payload = parse(prSchema,body); const pr=payload.pull_request;
    if (source.provider === 'github' && !payload.action) throw fail('VALIDATION');
    const action = payload.action ?? (pr.merged || pr.state === 'merged' ? 'merge' : pr.state === 'open' ? 'open' : 'closed');
    const merged = action === 'merge' || (action === 'closed' && pr.merged === true);
    if (!merged && !['opened','open'].includes(action)) return [];
    const occurred = merged ? pr.merged_at : pr.created_at;
    if (!occurred) throw fail('VALIDATION');
    return [{kind:'pr',ref:`${pr.number}:${merged?'merged':'opened'}`,url:origin+(source.provider==='github'?'/pull/':'/pulls/')+pr.number,
      title:(merged?'合并 PR #':'PR #')+pr.number+' '+(redactSummary(pr.title) ?? 'Pull Request'),occurredAt:new Date(occurred).toISOString(),authorEmail:email(pr.user.email),authorAccount:pr.user.id===undefined?null:`${source.provider}:${pr.user.id}`}];
  }
  return [];
}
