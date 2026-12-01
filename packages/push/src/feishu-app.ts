import { createHash } from 'node:crypto';
import type { SendResult } from './feishu.js';

export interface FeishuAppConfig {
  readonly appId: string;
  readonly appSecret: string;
  readonly timeoutMs: number;
}
export interface TokenCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
type Failure = Exclude<SendResult, { readonly status: 'sent' }>;
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const RETRY_CODES = new Set([11232, 11233, 230020, 9499, 99991400]);

/** 仅保留分类、HTTP 状态与错误码，不保存供应商可能回显的请求或凭据。 */
export class FeishuAppError extends Error {
  constructor(readonly result: Failure, readonly httpStatus?: number, readonly apiCode?: number) { super(result.error); }
}
const problem = (status: Failure['status'], error: string, httpStatus?: number, apiCode?: number) => new FeishuAppError({ status, error }, httpStatus, apiCode);

export function loadFeishuAppConfig(env: Readonly<Record<string, string | undefined>>): FeishuAppConfig | null {
  const appId = env.BOSS_FEISHU_APP_ID?.trim();
  const appSecret = env.BOSS_FEISHU_APP_SECRET?.trim();
  if (!appId && !appSecret) return null;
  if (!appId || appId.length > 128 || !/^cli_[a-zA-Z0-9]+$/.test(appId)) throw new Error('Invalid configuration: BOSS_FEISHU_APP_ID');
  if (!appSecret) throw new Error('Invalid configuration: BOSS_FEISHU_APP_SECRET');
  const timeoutMs = Number(env.BOSS_FEISHU_TIMEOUT_MS ?? 10_000);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Invalid configuration: BOSS_FEISHU_TIMEOUT_MS');
  return { appId, appSecret, timeoutMs };
}

/** 自建应用：只向已验证的 open_id 发送；应用凭据只保存在进程与 Redis。 */
export class FeishuApp {
  readonly appId: string;
  private readonly cacheKey: string;
  private pending: Promise<string> | null = null;
  constructor(private readonly config: FeishuAppConfig, private readonly cache: TokenCache, private readonly fetcher: Fetcher = fetch) {
    this.appId = config.appId;
    this.cacheKey = `boss:feishu:token:${createHash('sha256').update(`${config.appId}\0${config.appSecret}`).digest('hex')}`;
  }

  async lookupEmails(emails: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const requested = [...new Set(emails.map(email => email.trim().toLowerCase()).filter(Boolean))];
    const result = new Map<string, string>();
    for (let offset = 0; offset < requested.length; offset += 50) {
      const batch = requested.slice(offset, offset + 50);
      const payload = await this.authenticated('https://open.feishu.cn/open-apis/contact/v3/users/batch_get_id?user_id_type=open_id', { emails: batch, include_resigned: false });
      if (!object(payload.data) || !Array.isArray(payload.data.user_list)) throw problem('failed', '飞书通讯录响应格式不正确');
      for (const entry of payload.data.user_list) {
        if (!object(entry) || typeof entry.email !== 'string' || typeof entry.user_id !== 'string' || entry.user_id.length > 128 || !/^ou_[a-zA-Z0-9_-]+$/.test(entry.user_id)) continue;
        const email = entry.email.trim().toLowerCase();
        if (!batch.includes(email)) continue;
        const status = object(entry.status) ? entry.status : {};
        if (status.is_resigned === true || status.is_frozen === true || status.is_exited === true || status.is_unjoin === true) continue;
        result.set(email, entry.user_id);
      }
    }
    return result;
  }

  async send(card: unknown, context?: { readonly id: string; readonly recipient: string }): Promise<SendResult> {
    if (!context || !/^[a-f0-9-]{36}$/i.test(context.id) || !/^ou_[a-zA-Z0-9_-]+$/.test(context.recipient)) return { status: 'failed', error: '缺少已验证的飞书接收人或消息编号' };
    try {
      const body = { receive_id: context.recipient, msg_type: 'interactive', content: JSON.stringify(card), uuid: context.id };
      if (Buffer.byteLength(JSON.stringify(body)) > 30 * 1024) return { status: 'failed', error: '私聊卡片消息体超过 30 KB' };
      const result = await this.authenticated('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id', body);
      if (!object(result.data) || typeof result.data.message_id !== 'string' || !result.data.message_id || result.data.message_id.length > 128) return { status: 'unknown', error: '飞书未返回有效消息编号，需确认是否送达' };
      return { status: 'sent', externalMessageId: result.data.message_id };
    } catch (error) {
      return error instanceof FeishuAppError ? error.result : { status: 'failed', error: '飞书私聊准备失败' };
    }
  }

  private async authenticated(url: string, body: unknown): Promise<Json> {
    let token: string;
    try { token = await this.token(); }
    catch (error) {
      // 获取凭据失败时尚未发送消息，可以安全重试。
      if (error instanceof FeishuAppError && error.result.status === 'unknown') throw problem('retry', '获取飞书应用凭据失败，稍后重试');
      throw error;
    }
    try { return await this.request(url, JSON.stringify(body), token); }
    catch (error) {
      if (error instanceof FeishuAppError && (error.httpStatus === 401 || error.apiCode === 99991663 || error.apiCode === 99991665)) {
        await this.cache.del(this.cacheKey).catch(() => {});
        throw problem('retry', '飞书应用凭据已失效，稍后重试');
      }
      throw error;
    }
  }

  private token(): Promise<string> {
    if (!this.pending) this.pending = this.loadToken().finally(() => { this.pending = null; });
    return this.pending;
  }

  private async loadToken(): Promise<string> {
    try {
      const cached = await this.cache.get(this.cacheKey);
      if (cached) return cached;
      const payload = await this.request('https://accounts.feishu.cn/oauth/v3/token', new URLSearchParams({
        grant_type: 'client_credentials', client_id: this.config.appId, client_secret: this.config.appSecret,
      }).toString(), undefined, 'application/x-www-form-urlencoded');
      if (typeof payload.access_token !== 'string' || !payload.access_token || typeof payload.expires_in !== 'number' || !Number.isInteger(payload.expires_in) || payload.expires_in <= 0) throw problem('failed', '飞书应用凭据响应格式不正确');
      if (payload.expires_in > 300) await this.cache.set(this.cacheKey, payload.access_token, 'EX', payload.expires_in - 300);
      return payload.access_token;
    } catch (error) {
      if (error instanceof FeishuAppError) throw error;
      throw problem('retry', '飞书凭据缓存不可用');
    }
  }

  private async request(url: string, body: string, token?: string, contentType = 'application/json; charset=utf-8'): Promise<Json> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Json>((_resolve, reject) => {
      timer = setTimeout(() => { reject(problem('unknown', '飞书请求超时，结果未知')); controller.abort(); }, this.config.timeoutMs);
    });
    const run = async (): Promise<Json> => {
      let response: Response;
      try {
        response = await this.fetcher(url, { method: 'POST', redirect: 'manual', headers: {
          'content-type': contentType, ...(token ? { authorization: `Bearer ${token}` } : {}),
        }, body, signal: controller.signal });
      } catch (error) {
        const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
        throw problem(code && CONNECT_FAILURES.has(code) ? 'retry' : 'unknown', '飞书连接失败，需稍后确认');
      }
      if (!response.ok) {
        // 部分鉴权错误以 HTTP 400 返回业务码；只读取数字码，不保留供应商原文。
        let apiCode: number | undefined;
        if (response.status === 400) {
          const payload: unknown = await response.json().catch(() => null);
          if (object(payload) && Number.isSafeInteger(payload.code)) apiCode = payload.code as number;
        } else { void response.body?.cancel().catch(() => {}); }
        throw problem(response.status === 429 || response.status >= 500 || apiCode !== undefined && RETRY_CODES.has(apiCode) ? 'retry' : 'failed', `飞书 HTTP ${response.status}`, response.status, apiCode);
      }
      const payload: unknown = await response.json().catch(() => null);
      if (!object(payload) || typeof payload.code !== 'number' || !Number.isSafeInteger(payload.code)) throw problem('unknown', '飞书响应格式不正确，结果未知');
      if (payload.code !== 0) throw problem(RETRY_CODES.has(payload.code) ? 'retry' : 'failed', `飞书接口错误（${payload.code}）`, response.status, payload.code);
      return payload;
    };
    try { return await Promise.race([run(), timeout]); }
    finally { clearTimeout(timer); }
  }
}
