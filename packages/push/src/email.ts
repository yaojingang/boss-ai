import nodemailer from 'nodemailer';
import type { SendMailOptions } from 'nodemailer/lib/mailer';
import { z } from 'zod';
import type { SendResult } from './feishu.js';

export interface SmtpConfig { readonly host: string; readonly port: number; readonly user: string; readonly password: string; readonly from: string }
export interface MailTransport {
  sendMail(message: SendMailOptions): Promise<{ readonly accepted?: readonly string[]; readonly rejected?: readonly string[]; readonly messageId?: string }>;
}
export const validEmail = (value: string) => value.length <= 320 && z.email().safeParse(value).success;
const payloadSchema = z.object({ subject: z.string().min(1).max(200).regex(/^[^\r\n]+$/), text: z.string().min(1).max(50_000) }).strict();
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function loadSmtpConfig(env: Readonly<Record<string, string | undefined>>): SmtpConfig | null {
  const keys = ['BOSS_SMTP_HOST', 'BOSS_SMTP_USER', 'BOSS_SMTP_PASSWORD', 'BOSS_SMTP_FROM', 'BOSS_SMTP_PORT'] as const;
  if (!keys.some(key => env[key])) return null;
  const invalid = (key: string): never => { throw new Error(`Invalid configuration: ${key}`); };
  const host = env.BOSS_SMTP_HOST?.trim() ?? '';
  if (!host || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) invalid('BOSS_SMTP_HOST');
  const port = Number(env.BOSS_SMTP_PORT ?? 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) invalid('BOSS_SMTP_PORT');
  const user = env.BOSS_SMTP_USER?.trim() ?? '';
  if (!user || /[\r\n]/.test(user)) invalid('BOSS_SMTP_USER');
  const password = env.BOSS_SMTP_PASSWORD ?? '';
  if (!password) invalid('BOSS_SMTP_PASSWORD');
  const from = env.BOSS_SMTP_FROM?.trim() ?? '';
  if (!validEmail(from)) invalid('BOSS_SMTP_FROM');
  return { host, port, user, password, from };
}

/** 每条邮件独立发送；STARTTLS 用于非 465 端口，本机回环 SMTP 可用于验收。 */
export class SmtpChannel {
  private readonly transport: MailTransport;
  constructor(private readonly config: SmtpConfig, transport?: MailTransport) {
    this.transport = transport ?? nodemailer.createTransport({
      host: config.host, port: config.port, secure: config.port === 465,
      requireTLS: config.port !== 465 && !LOOPBACK.has(config.host),
      auth: { user: config.user, pass: config.password },
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
      logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
    });
  }

  async send(payload: unknown, context?: { readonly id: string; readonly recipient: string }): Promise<SendResult> {
    const parsed = payloadSchema.safeParse(payload);
    if (!parsed.success || !context || !/^[a-f0-9-]{36}$/i.test(context.id) || !validEmail(context.recipient)) return { status: 'failed', error: '邮件内容或接收人格式不正确' };
    try {
      const messageId = `<${context.id}@boss-ai.local>`;
      const result = await this.transport.sendMail({ from: this.config.from, to: context.recipient,
        ...parsed.data, messageId, disableFileAccess: true, disableUrlAccess: true });
      if (!result.accepted?.some(address => address.toLowerCase() === context.recipient.toLowerCase())) return { status: 'failed', error: 'SMTP 未接受目标收件人' };
      return { status: 'sent', externalMessageId: result.messageId && result.messageId.length <= 128 ? result.messageId : messageId };
    } catch (error) {
      // 仅记录分类；SMTP 原始响应可能回显邮箱、凭据与邮件内容。
      const failure = error as { code?: string; syscall?: string; responseCode?: number } | null;
      if (typeof failure?.responseCode === 'number' && failure.responseCode >= 400 && failure.responseCode < 600) {
        return { status: failure.responseCode < 500 ? 'retry' : 'failed', error: `SMTP ${failure.responseCode}` };
      }
      if (['EAUTH', 'ENOAUTH', 'ETLS', 'EREQUIRETLS', 'EENVELOPE', 'EMESSAGE', 'EFILEACCESS', 'EURLACCESS'].includes(failure?.code ?? '')) return { status: 'failed', error: 'SMTP 配置或邮件内容被拒绝' };
      // 锁定版本将 DATA 后的断线也标记为 CONN；只重试能确认未建立连接的失败。
      if (failure?.code === 'EDNS' || failure?.syscall === 'connect') return { status: 'retry', error: 'SMTP 发送前连接失败，稍后重试' };
      return { status: 'unknown', error: 'SMTP 发送结果未知，请确认收件箱后再重发' };
    }
  }
}
