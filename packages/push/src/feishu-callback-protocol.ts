import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import { digestCardValueSchema } from '../../contracts/src/digest-cards.js';
import { fail } from '../../iam/src/errors.js';

export interface FeishuCallbackConfig {
  readonly orgId: string;
  readonly appId: string;
  readonly tenantKey: string;
  readonly verificationToken: string;
  readonly encryptKey: string;
}
const callbackKeys = ['BOSS_FEISHU_CALLBACK_ORG_ID', 'BOSS_FEISHU_CALLBACK_TENANT_KEY', 'BOSS_FEISHU_VERIFICATION_TOKEN', 'BOSS_FEISHU_ENCRYPT_KEY'] as const;
const nonempty = z.string().min(1).max(256);
const configSchema = z.object({
  BOSS_FEISHU_CALLBACK_ORG_ID: z.uuid(),
  BOSS_FEISHU_CALLBACK_TENANT_KEY: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  BOSS_FEISHU_VERIFICATION_TOKEN: nonempty,
  BOSS_FEISHU_ENCRYPT_KEY: nonempty,
  BOSS_FEISHU_APP_ID: z.string().regex(/^cli_[a-zA-Z0-9]{1,124}$/),
  BOSS_FEISHU_APP_SECRET: nonempty,
});
/** 回调单独启用，应用、租户和组织都由部署配置绑定。错误仅含变量名。 */
export function loadFeishuCallbackConfig(env: NodeJS.ProcessEnv): FeishuCallbackConfig | null {
  if (!callbackKeys.some(key => Boolean(env[key]))) return null;
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid Feishu callback configuration: ${parsed.error.issues.map(issue => issue.path.join('.')).join(', ')}`);
  const c = parsed.data;
  return { orgId: c.BOSS_FEISHU_CALLBACK_ORG_ID, appId: c.BOSS_FEISHU_APP_ID, tenantKey: c.BOSS_FEISHU_CALLBACK_TENANT_KEY, verificationToken: c.BOSS_FEISHU_VERIFICATION_TOKEN, encryptKey: c.BOSS_FEISHU_ENCRYPT_KEY };
}
const equal = (actual: string, expected: string) => {
  const a = Buffer.from(actual); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};
const id = z.string().min(1).max(128);
const actionSchema = z.object({
  schema: z.literal('2.0'),
  header: z.object({ event_id: id, event_type: z.literal('card.action.trigger'), app_id: id, tenant_key: id, token: nonempty }),
  event: z.object({
    operator: z.object({ open_id: id, tenant_key: id }),
    context: z.object({ open_message_id: id }),
    action: z.object({ tag: z.literal('button'), value: digestCardValueSchema, form_value: z.unknown().optional() }),
  }),
});
const challengeSchema = z.object({ type: z.literal('url_verification'), token: nonempty, challenge: z.string().min(1).max(1024) });
const envelopeSchema = z.object({ encrypt: z.string().min(1).max(100_000).regex(/^[a-zA-Z0-9+/]+={0,2}$/) }).strict();

/** 飞书实发回调也使用 Go 时间文本；时效按数值偏移计算，签名仍使用原始头。 */
function requestTime(timestamp: string): number | null {
  if (/^\d{10}$/.test(timestamp)) return Number(timestamp) * 1000;
  if (timestamp.length > 128) return null;
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))? ([+-])(\d{2})(\d{2}) [A-Za-z]{1,10}(?: m=[+-]\d+(?:\.\d{1,9})?)?$/.exec(timestamp);
  if (!match) return null;
  const [, date, time, fraction = '', sign, hours, minutes] = match;
  const iso = `${date}T${time}`;
  const wallTime = Date.parse(`${iso}.${fraction.padEnd(3, '0').slice(0, 3)}Z`);
  if (!Number.isFinite(wallTime) || new Date(wallTime).toISOString().slice(0, 19) !== iso || Number(hours) > 23 || Number(minutes) > 59) return null;
  return wallTime - (sign === '+' ? 1 : -1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
}

/** 飞书签名覆盖原始请求体；先验签再解密。仅 URL 校验允许无签名的 token 验证。 */
export function verifyFeishuCallback(config: FeishuCallbackConfig, headers: IncomingHttpHeaders, raw: Buffer | undefined, now: Date) {
  if (!raw || raw.length === 0 || raw.length > 64 * 1024) throw fail('UNAUTHENTICATED');
  const timestamp = headers['x-lark-request-timestamp'];
  const nonce = headers['x-lark-request-nonce'];
  const signature = headers['x-lark-signature'];
  const signed = timestamp !== undefined || nonce !== undefined || signature !== undefined;
  if (signed) {
    const sentAt = typeof timestamp === 'string' ? requestTime(timestamp) : null;
    if (typeof timestamp !== 'string' || sentAt === null || Math.abs(now.getTime() - sentAt) > 300_000
      || typeof nonce !== 'string' || !nonce.length || nonce.length > 256 || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) throw fail('UNAUTHENTICATED');
    const expected = createHash('sha256').update(timestamp + nonce + config.encryptKey).update(raw).digest('hex');
    if (!equal(signature, expected)) throw fail('UNAUTHENTICATED');
  }
  let input: unknown;
  try {
    input = JSON.parse(raw.toString('utf8'));
    if (input && typeof input === 'object' && 'encrypt' in input) {
      const envelope = envelopeSchema.parse(input);
      const bytes = Buffer.from(envelope.encrypt, 'base64');
      if (bytes.length < 32 || bytes.length % 16 !== 0 || bytes.toString('base64') !== envelope.encrypt) throw new Error();
      const decipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(config.encryptKey).digest(), bytes.subarray(0, 16));
      input = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString('utf8'));
    }
  } catch { throw fail('UNAUTHENTICATED'); }
  const challenge = challengeSchema.safeParse(input);
  if (challenge.success) {
    if (!equal(challenge.data.token, config.verificationToken)) throw fail('UNAUTHENTICATED');
    return { type: 'challenge' as const, challenge: challenge.data.challenge };
  }
  if (!signed) throw fail('UNAUTHENTICATED');
  const parsed = actionSchema.safeParse(input);
  if (!parsed.success) throw fail('VALIDATION');
  const { header, event } = parsed.data;
  if (!equal(header.token, config.verificationToken) || header.app_id !== config.appId || header.tenant_key !== config.tenantKey || event.operator.tenant_key !== config.tenantKey) throw fail('UNAUTHENTICATED');
  const action = { eventId: header.event_id, openId: event.operator.open_id, messageId: event.context.open_message_id, value: event.action.value, form: event.action.form_value };
  // JSON 字段顺序、加密 IV 和重试时间戳不影响同一业务事件的识别。
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => [k, canonical(value)])) : v;
  return { type: 'action' as const, ...action, requestHash: createHash('sha256').update(JSON.stringify(canonical(action))).digest('hex') };
}
