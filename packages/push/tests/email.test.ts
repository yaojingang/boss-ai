import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { SmtpChannel, loadSmtpConfig, type MailTransport } from '../src/email.js';
import { weeklyPeriod } from '../src/weekly-review.js';

const env = { BOSS_SMTP_HOST: 'smtp.example.com', BOSS_SMTP_USER: 'report', BOSS_SMTP_PASSWORD: 'fixture-secret', BOSS_SMTP_FROM: 'report@example.com' };
const config = { host: 'smtp.example.com', port: 587, user: 'report', password: 'fixture-secret', from: 'report@example.com' };
const context = { id: '16529a45-1d0c-49c9-87fd-e252b39747c5', recipient: 'boss@example.com' };
const message = { subject: '周度价值复盘', text: '公开任务与 Token 统计' };

describe('SMTP channel', () => {
  it('uses the organization business week across UTC day and daylight-saving boundaries', () => {
    expect(weeklyPeriod(new Date('2026-11-15T23:59:00Z'), 'Asia/Shanghai')).toMatchObject({ weekday: 1, start: '2026-11-09', end: '2026-11-16', lastDate: '2026-11-15' });
    expect(weeklyPeriod(new Date('2026-11-15T23:59:00Z'), 'America/Los_Angeles')).toMatchObject({ weekday: 7, start: '2026-11-02', end: '2026-11-09' });
    expect(weeklyPeriod(new Date('2026-11-02T14:30:00Z'), 'America/New_York')).toMatchObject({ start: '2026-10-26', end: '2026-11-02' });
  });
  it('keeps an unconfigured channel off and validates configuration without echoing secrets', () => {
    expect(loadSmtpConfig({})).toBeNull();
    expect(loadSmtpConfig(env)).toEqual(config);
    expect(loadSmtpConfig({ ...env, BOSS_SMTP_PORT: '465' })?.port).toBe(465);
    for (const overrides of [{ BOSS_SMTP_HOST: 'smtp://fixture-secret@host' }, { BOSS_SMTP_PASSWORD: '' }, { BOSS_SMTP_FROM: 'a@example.com\r\nBcc: hidden@example.com' }, { BOSS_SMTP_PORT: '0' }]) {
      expect(() => loadSmtpConfig({ ...env, ...overrides })).toThrow(/^Invalid configuration: BOSS_SMTP_/);
      try { loadSmtpConfig({ ...env, ...overrides }); } catch (error) { expect(String(error)).not.toContain('fixture-secret'); }
    }
  });

  it('sends one plain-text message with an outbox-based Message-ID', async () => {
    const sendMail = vi.fn(async () => ({ accepted: [context.recipient], messageId: '<stored@example.com>' }));
    const channel = new SmtpChannel(config, { sendMail });
    expect(await channel.send(message, context)).toEqual({ status: 'sent', externalMessageId: '<stored@example.com>' });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: config.from, to: context.recipient, subject: message.subject, text: message.text,
      messageId: `<${context.id}@boss-ai.local>`, disableFileAccess: true, disableUrlAccess: true,
    }));
    expect(JSON.stringify(sendMail.mock.calls)).not.toContain(config.password);
  });

  it('rejects malformed payloads and recipients before contacting SMTP', async () => {
    const sendMail = vi.fn();
    const channel = new SmtpChannel(config, { sendMail });
    for (const [payload, target] of [[message, undefined], [{ ...message, subject: 'subject\r\nBcc: hidden@example.com' }, context], [message, { ...context, recipient: 'boss@example.com\nother@example.com' }], [{ html: '<script/>' }, context]] as const) {
      expect((await channel.send(payload, target)).status).toBe('failed');
    }
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 'EDNS' }, 'retry'],
    [{ code: 'ESOCKET', command: 'CONN', syscall: 'connect' }, 'retry'],
    [{ code: 'ESOCKET', command: 'CONN' }, 'unknown'],
    [{ responseCode: 451, command: 'DATA' }, 'retry'],
    [{ responseCode: 550, command: 'RCPT TO' }, 'failed'],
    [{ code: 'EAUTH' }, 'failed'],
    [{ code: 'ETLS' }, 'failed'],
    [{ code: 'ETIMEDOUT', command: 'DATA' }, 'unknown'],
    [{ code: 'ECONNECTION', command: 'DATA' }, 'unknown'],
    [{ code: 'ETIMEDOUT', command: 'CONN' }, 'unknown'],
    [{ code: 'unexpected' }, 'unknown'],
  ])('classifies SMTP failure %j as %s without exposing provider text', async (failure, status) => {
    const transport: MailTransport = { async sendMail() { throw { ...failure, message: 'fixture-secret full private content', response: 'private provider response' }; } };
    const result = await new SmtpChannel(config, transport).send(message, context);
    expect(result.status).toBe(status);
    expect(JSON.stringify(result)).not.toMatch(/fixture-secret|private content|provider response/);
  });

  it('requires SMTP acceptance of the intended recipient', async () => {
    const channel = new SmtpChannel(config, { async sendMail() { return { accepted: [], rejected: [context.recipient] }; } });
    expect((await channel.send(message, context)).status).toBe('failed');
  });

  it.each([false, true])('uses a real local SMTP socket and preserves unknown results after DATA (disconnect=%s)', async disconnect => {
    const sockets = new Set<Socket>();
    let received = '';
    const server = createServer(socket => {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.setEncoding('utf8');
      socket.write('220 localhost ESMTP\r\n');
      let buffer = ''; let data = false;
      socket.on('data', chunk => {
        buffer += chunk;
        while (buffer.includes('\r\n')) {
          const end = buffer.indexOf('\r\n'); const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          if (data) {
            if (line === '.') { data = false; if (disconnect) socket.destroy(); else socket.write('250 queued\r\n'); } else received += line + '\n';
          } else if (line.startsWith('EHLO')) socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
          else if (line.startsWith('AUTH')) socket.write('235 authenticated\r\n');
          else if (line === 'DATA') { data = true; socket.write('354 content\r\n'); }
          else if (line === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing SMTP address');
      const channel = new SmtpChannel({ ...config, host: '127.0.0.1', port: address.port });
      expect((await channel.send({ subject: 'Local weekly review', text: 'Public task evidence' }, context)).status).toBe(disconnect ? 'unknown' : 'sent');
      expect(received).toContain('Public task evidence');
      expect(received).toContain(`Message-ID: <${context.id}@boss-ai.local>`);
      expect(received).toContain('To: boss@example.com');
    } finally { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
