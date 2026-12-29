import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { reachFor, type Actor } from '../../authz/src/index.js';
import {
  isValidLlmBaseUrl,
  llmSettingsTestSchema,
  llmSettingsUpdateSchema,
  sameLlmEndpoint,
  type CollectorSummarizerHint,
  type LlmSettingsView,
  type LlmTestResult,
} from '../../contracts/src/llm-settings.js';
import type { ModelQuota } from '../../contracts/src/tasks.js';
import { withOrgTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { fail } from '../../iam/src/errors.js';
import type { LlmConfig } from './openai.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_DAILY_LIMIT = 300;
const KEY_PREFIX = 'v1:';

export interface ResolvedOrgLlm {
  readonly config: LlmConfig | null;
  readonly source: 'org' | 'env' | 'none';
  readonly dailyCallLimit: number;
  readonly collectorSummarizeEnabled: boolean;
  readonly revision: string;
}

export interface LlmSettingsOptions {
  /** 用于加密组织 API Key 的服务端密钥；生产可设 BOSS_LLM_SETTINGS_SECRET，未设时回退到数据库凭据派生。 */
  readonly encryptionSecret: string;
  readonly envFallback?: LlmConfig | null;
  readonly defaultDailyCallLimit?: number;
  readonly fetcher?: typeof fetch;
  readonly now?: () => Date;
}

interface SettingsRow {
  enabled: boolean;
  base_url: string;
  model: string;
  api_key_encrypted: string | null;
  api_key_hint: string | null;
  timeout_ms: number;
  daily_call_limit: number;
  collector_summarize_enabled: boolean;
  updated_at: Date;
}

export function maskApiKey(raw: string): string {
  const key = raw.trim();
  if (!key) return '';
  if (key.length <= 8) return '••••';
  const prefixMatch = key.match(/^([A-Za-z]{2,6}-)/);
  const prefix = prefixMatch ? prefixMatch[1]! : '';
  const tail = key.slice(-4);
  return `${prefix}••••${tail}`;
}

function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(`boss-llm-settings:${secret}`).digest();
}

export function encryptApiKey(plaintext: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${KEY_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptApiKey(encoded: string, secret: string): string | null {
  if (!encoded.startsWith(KEY_PREFIX)) return null;
  const parts = encoded.slice(KEY_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0]!, 'base64');
    const tag = Buffer.from(parts[1]!, 'base64');
    const ciphertext = Buffer.from(parts[2]!, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export async function readOrgLlmQuota(client: PoolClient, orgId: string, enabled: boolean, limit: number): Promise<ModelQuota> {
  const { rows } = await client.query<{ calls: number }>(
    `SELECT (SELECT count(*)::int FROM boss.llm_calls c WHERE c.created_at >=
      (date_trunc('day', now() AT TIME ZONE o.timezone) AT TIME ZONE o.timezone)
      AND NOT EXISTS (SELECT 1 FROM boss.llm_call_reservations r WHERE r.id=c.id)) +
      (SELECT count(*)::int FROM boss.llm_call_reservations r WHERE r.created_at >=
      (date_trunc('day', now() AT TIME ZONE o.timezone) AT TIME ZONE o.timezone)) AS calls FROM boss.orgs o WHERE o.id=$1`,
    [orgId],
  );
  const used = rows[0]?.calls ?? 0;
  return { enabled, used, limit, remaining: Math.max(0, limit - used) };
}

function canView(actor: Actor): boolean {
  return reachFor(actor, 'boss.model.manage').kind === 'org' || reachFor(actor, 'boss.team.view').kind !== 'none';
}

function canManage(actor: Actor): boolean {
  return reachFor(actor, 'boss.model.manage').kind === 'org';
}

function revisionOf(row: SettingsRow | undefined, envFallback: LlmConfig | null): string {
  if (row?.enabled && row.base_url && row.model && row.api_key_encrypted) {
    return createHash('sha256')
      .update(`org:${row.model}:${row.collector_summarize_enabled ? '1' : '0'}:${row.updated_at.toISOString()}`)
      .digest('hex')
      .slice(0, 16);
  }
  if (envFallback) {
    return createHash('sha256')
      .update(`env:${envFallback.model}:${row?.collector_summarize_enabled === false ? '0' : '1'}`)
      .digest('hex')
      .slice(0, 16);
  }
  return 'none';
}

export class LlmSettingsService {
  private readonly encryptionSecret: string;
  private readonly envFallback: LlmConfig | null;
  private readonly defaultDailyLimit: number;
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly pool: ConnectionPool, options: LlmSettingsOptions) {
    this.encryptionSecret = options.encryptionSecret;
    this.envFallback = options.envFallback ?? null;
    this.defaultDailyLimit = options.defaultDailyCallLimit ?? DEFAULT_DAILY_LIMIT;
    this.fetcher = options.fetcher ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  private resolveFromRow(row: SettingsRow | undefined): ResolvedOrgLlm {
    const dailyCallLimit = row?.daily_call_limit ?? this.defaultDailyLimit;
    const collectorSummarizeEnabled = row?.collector_summarize_enabled ?? true;
    const revision = revisionOf(row, this.envFallback);
    if (row?.enabled && row.base_url && row.model && row.api_key_encrypted && isValidLlmBaseUrl(row.base_url)) {
      const apiKey = decryptApiKey(row.api_key_encrypted, this.encryptionSecret);
      if (apiKey) {
        return {
          config: { baseUrl: row.base_url, apiKey, model: row.model, timeoutMs: row.timeout_ms },
          source: 'org',
          dailyCallLimit,
          collectorSummarizeEnabled,
          revision,
        };
      }
    }
    if (this.envFallback) {
      return {
        config: this.envFallback,
        source: 'env',
        dailyCallLimit,
        collectorSummarizeEnabled,
        revision,
      };
    }
    return {
      config: null,
      source: 'none',
      dailyCallLimit,
      collectorSummarizeEnabled,
      revision: 'none',
    };
  }

  private async readRow(client: PoolClient, orgId: string): Promise<SettingsRow | undefined> {
    const { rows } = await client.query<SettingsRow>(
      `SELECT enabled, base_url, model, api_key_encrypted, api_key_hint, timeout_ms, daily_call_limit, collector_summarize_enabled, updated_at
         FROM boss.llm_settings WHERE org_id = $1`,
      [orgId],
    );
    return rows[0];
  }

  async resolveForOrg(orgId: string): Promise<ResolvedOrgLlm> {
    return withOrgTransaction(this.pool, { orgId }, async ({ client }) => this.resolveFromRow(await this.readRow(client, orgId)), {
      isolationLevel: 'repeatable read',
      readOnly: true,
    });
  }

  async resolveForClient(client: PoolClient, orgId: string): Promise<ResolvedOrgLlm> {
    return this.resolveFromRow(await this.readRow(client, orgId));
  }

  async collectorHint(client: PoolClient, orgId: string): Promise<CollectorSummarizerHint> {
    const resolved = this.resolveFromRow(await this.readRow(client, orgId));
    const enabled = resolved.config !== null && resolved.collectorSummarizeEnabled;
    return { enabled, revision: enabled ? resolved.revision : 'none' };
  }

  async view(actor: Actor): Promise<LlmSettingsView> {
    if (!canView(actor)) throw fail('FORBIDDEN');
    return withOrgTransaction(this.pool, actor, async ({ client }) => {
      const row = await this.readRow(client, actor.orgId);
      const resolved = this.resolveFromRow(row);
      const quota = await readOrgLlmQuota(client, actor.orgId, resolved.config !== null, resolved.dailyCallLimit);
      return {
        enabled: row?.enabled ?? false,
        baseUrl: row?.base_url ?? '',
        model: row?.model ?? '',
        hasApiKey: Boolean(row?.api_key_encrypted),
        apiKeyHint: row?.api_key_hint ?? null,
        timeoutMs: row?.timeout_ms ?? DEFAULT_TIMEOUT_MS,
        dailyCallLimit: row?.daily_call_limit ?? this.defaultDailyLimit,
        collectorSummarizeEnabled: row?.collector_summarize_enabled ?? true,
        activeSource: resolved.source,
        envConfigured: this.envFallback !== null,
        envModel: this.envFallback?.model ?? null,
        quota,
        canManage: canManage(actor),
        updatedAt: row?.updated_at.toISOString() ?? null,
      };
    }, { isolationLevel: 'repeatable read', readOnly: true });
  }

  async update(actor: Actor, rawInput: unknown): Promise<LlmSettingsView> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const parsed = llmSettingsUpdateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    }
    const input = parsed.data;
    await withOrgTransaction(this.pool, actor, async ({ client }) => {
      const existing = await this.readRow(client, actor.orgId);
      if (existing?.api_key_encrypted && !input.apiKey && !input.clearApiKey
        && !sameLlmEndpoint(input.baseUrl, existing.base_url)) {
        throw fail('VALIDATION', [{ path: 'apiKey', message: '更换接口地址时，请重新输入 API Key 或清除原密钥' }]);
      }
      const nextEncrypted = input.clearApiKey
        ? null
        : input.apiKey
          ? encryptApiKey(input.apiKey, this.encryptionSecret)
          : existing?.api_key_encrypted ?? null;
      const nextHint = input.clearApiKey
        ? null
        : input.apiKey
          ? maskApiKey(input.apiKey)
          : existing?.api_key_hint ?? null;

      if (input.enabled) {
        if (!input.baseUrl || !isValidLlmBaseUrl(input.baseUrl)) {
          throw fail('VALIDATION', [{ path: 'baseUrl', message: '请填写有效的 HTTPS（或本机回环）接口地址' }]);
        }
        if (!input.model) {
          throw fail('VALIDATION', [{ path: 'model', message: '请填写模型标识' }]);
        }
        if (!nextEncrypted) {
          throw fail('VALIDATION', [{ path: 'apiKey', message: '启用组织模型时必须配置 API Key' }]);
        }
      }

      await client.query(
        `INSERT INTO boss.llm_settings (
           org_id, enabled, base_url, model, api_key_encrypted, api_key_hint,
           timeout_ms, daily_call_limit, collector_summarize_enabled, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (org_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           base_url = EXCLUDED.base_url,
           model = EXCLUDED.model,
           api_key_encrypted = EXCLUDED.api_key_encrypted,
           api_key_hint = EXCLUDED.api_key_hint,
           timeout_ms = EXCLUDED.timeout_ms,
           daily_call_limit = EXCLUDED.daily_call_limit,
           collector_summarize_enabled = EXCLUDED.collector_summarize_enabled,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at`,
        [
          actor.orgId, input.enabled, input.baseUrl, input.model, nextEncrypted, nextHint,
          input.timeoutMs, input.dailyCallLimit, input.collectorSummarizeEnabled, actor.memberId, this.now(),
        ],
      );
      await client.query(
        `INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id, detail)
         VALUES ($1, $2, 'llm_settings.updated', 'org', $1, $3)`,
        [actor.orgId, actor.memberId, JSON.stringify({
          enabled: input.enabled,
          model: input.model,
          hasApiKey: Boolean(nextEncrypted),
          dailyCallLimit: input.dailyCallLimit,
          collectorSummarizeEnabled: input.collectorSummarizeEnabled,
        })],
      );
    });
    return this.view(actor);
  }

  async testConnection(actor: Actor, rawInput: unknown = {}): Promise<LlmTestResult> {
    if (!canManage(actor)) throw fail('FORBIDDEN');
    const parsed = llmSettingsTestSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw fail('VALIDATION', parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })));
    }
    const input = parsed.data;
    const stored = await withOrgTransaction(this.pool, actor, async ({ client }) => this.readRow(client, actor.orgId), { isolationLevel: 'repeatable read', readOnly: true });
    const baseUrl = input.baseUrl || stored?.base_url || this.envFallback?.baseUrl || '';
    const model = input.model || stored?.model || this.envFallback?.model || '';
    let apiKey = input.apiKey;
    if (!apiKey && stored?.api_key_encrypted && sameLlmEndpoint(baseUrl, stored.base_url)) {
      apiKey = decryptApiKey(stored.api_key_encrypted, this.encryptionSecret) ?? undefined;
    }
    if (!apiKey && this.envFallback && sameLlmEndpoint(baseUrl, this.envFallback.baseUrl)) {
      apiKey = this.envFallback.apiKey;
    }
    const timeoutMs = input.timeoutMs ?? Math.min(stored?.timeout_ms ?? 30_000, 30_000);

    if (!baseUrl || !isValidLlmBaseUrl(baseUrl) || !model || !apiKey) {
      return { ok: false, model: model || '未指定', latencyMs: 0, message: '请先完整填写接口地址、模型名称和 API Key' };
    }

    const started = Date.now();
    try {
      const response = await this.fetcher(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 32,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: '只输出 JSON：{"ok":true}' },
            { role: 'user', content: 'ping' },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, model, latencyMs, message: `模型接口返回异常状态（HTTP ${response.status}），请检查地址、密钥与模型标识` };
      }
      const body = await response.json() as { choices?: { message?: { content?: string } }[] };
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        return { ok: false, model, latencyMs, message: '模型接口返回内容为空，请确认兼容 OpenAI Chat Completions 格式' };
      }
      return { ok: true, model, latencyMs, message: `连接成功：模型 ${model} 响应正常（${latencyMs} ms）` };
    } catch {
      return { ok: false, model, latencyMs: Math.max(1, Date.now() - started), message: '无法连接模型接口或请求超时，请检查网络与地址' };
    }
  }
}
