import { createHmac } from 'node:crypto';

export interface FeishuBotConfig {
  readonly webhook: string;
  /** 群机器人“签名校验”密钥；未开启签名校验时为空。 */
  readonly secret: string | null;
  readonly timeoutMs: number;
}

/** sent：已送达；retry：可稍后重试；failed：配置或内容错误，重试无用；unknown：请求已发出但结果未知，不自动重发。 */
export type SendResult =
  | { readonly status: 'sent'; readonly externalMessageId?: string }
  | { readonly status: 'retry' | 'failed' | 'unknown'; readonly error: string };

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
// 频率限制与服务端繁忙可重试；其余错误码多为签名、关键词或内容问题。
const RETRYABLE_CODES = new Set([11232, 9499]);
// 只有能确定尚未建立连接的失败才允许重发；连接重置和读响应超时均可能已送达。
const CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const UNKNOWN: SendResult = { status: 'unknown', error: '请求已发出但未收到响应' };

/** 读取群机器人配置。校验失败只报配置项名称，不回显地址里的令牌。 */
export function loadFeishuBotConfig(env: Readonly<Record<string, string | undefined>>): FeishuBotConfig | null {
  const webhook = env.BOSS_FEISHU_BOT_WEBHOOK?.trim();
  if (!webhook) return null;
  let url: URL;
  try {
    url = new URL(webhook);
  } catch {
    throw new Error('Invalid configuration: BOSS_FEISHU_BOT_WEBHOOK');
  }
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.username || url.password || url.port || url.search || url.hash
    || !/^\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9_-]+$/.test(url.pathname)) {
    throw new Error('Invalid configuration: BOSS_FEISHU_BOT_WEBHOOK');
  }
  const timeoutMs = Number(env.BOSS_FEISHU_TIMEOUT_MS ?? 10_000);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('Invalid configuration: BOSS_FEISHU_TIMEOUT_MS');
  }
  return { webhook, secret: env.BOSS_FEISHU_BOT_SECRET?.trim() || null, timeoutMs };
}

/** 飞书自定义机器人签名：以“时间戳\n密钥”为 HMAC-SHA256 的密钥，对空串签名后 Base64。 */
export function signFeishu(timestampSeconds: number, secret: string): string {
  return createHmac('sha256', `${timestampSeconds}\n${secret}`).update('').digest('base64');
}

/** 飞书群机器人：只发送交互卡片。发送结果分类决定发件箱是否重试。 */
export class FeishuBot {
  constructor(
    private readonly config: FeishuBotConfig,
    private readonly fetcher: Fetcher = (url, init) => fetch(url, init),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async send(card: unknown): Promise<SendResult> {
    const timestamp = Math.floor(this.now().getTime() / 1000);
    const body = this.config.secret
      ? { msg_type: 'interactive', card, timestamp: String(timestamp), sign: signFeishu(timestamp, this.config.secret) }
      : { msg_type: 'interactive', card };
    let encoded: string;
    try {
      encoded = JSON.stringify(body);
    } catch {
      return { status: 'failed', error: '消息体格式不正确' };
    }
    // 飞书自定义机器人限制请求体为 20 KB，按最终 JSON 的 UTF-8 字节数校验。
    if (Buffer.byteLength(encoded, 'utf8') > 20 * 1024) return { status: 'failed', error: '消息体超过 20 KB' };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<SendResult>(resolve => {
      timer = setTimeout(() => {
        resolve(UNKNOWN);
        controller.abort();
      }, this.config.timeoutMs);
    });
    try {
      // 超时覆盖获取响应头和读取响应体；禁止携带签名与卡片跟随重定向。
      return await Promise.race([this.request(encoded, controller.signal, 'sign' in body ? [body.sign] : []), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(body: string, signal: AbortSignal, redactions: readonly string[]): Promise<SendResult> {
    let response: Response;
    try {
      response = await this.fetcher(this.config.webhook, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body, signal,
      });
    } catch (error) {
      const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
      return code && CONNECT_FAILURES.has(code) ? { status: 'retry', error: `连接失败：${code}` } : UNKNOWN;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { status: response.status === 429 || response.status >= 500 ? 'retry' : 'failed', error: `HTTP ${response.status}` };
    }
    const payload = await response.json().catch(() => null) as { code?: number; msg?: string; StatusCode?: number; StatusMessage?: string } | null;
    const code = payload?.code ?? payload?.StatusCode;
    if (code === 0) return { status: 'sent' };
    if (typeof code !== 'number' || !Number.isSafeInteger(code)) return UNKNOWN;
    let message = payload?.msg ?? payload?.StatusMessage;
    if (typeof message !== 'string') message = '飞书接口错误';
    // 外部错误文本可能回显凭据，脱敏后再写入发件箱或返回页面。
    for (const secret of [...redactions, this.config.webhook, new URL(this.config.webhook).pathname.split('/').at(-1), this.config.secret]) {
      if (secret) message = message.split(secret).join('[已隐藏]');
    }
    const error = `${message.slice(0, 200)} (${code})`;
    return { status: RETRYABLE_CODES.has(code) ? 'retry' : 'failed', error };
  }
}
