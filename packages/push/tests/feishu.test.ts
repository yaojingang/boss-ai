import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeishuBot, loadFeishuBotConfig, signFeishu } from '../src/feishu.js';

const HOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123';
const card = { header: { title: { tag: 'plain_text', content: '测试' } }, elements: [] };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.useRealTimers());

describe('loadFeishuBotConfig', () => {
  it('returns null when no webhook is configured', () => {
    expect(loadFeishuBotConfig({})).toBeNull();
  });

  it('accepts only Feishu or Lark bot webhooks over HTTPS', () => {
    expect(loadFeishuBotConfig({ BOSS_FEISHU_BOT_WEBHOOK: HOOK })).toMatchObject({ webhook: HOOK, secret: null });
    expect(loadFeishuBotConfig({ BOSS_FEISHU_BOT_WEBHOOK: 'https://open.larksuite.com/open-apis/bot/v2/hook/x', BOSS_FEISHU_BOT_SECRET: 's' })).toMatchObject({ secret: 's' });
    for (const bad of ['http://open.feishu.cn/open-apis/bot/v2/hook/x', 'https://example.com/open-apis/bot/v2/hook/x', 'https://open.feishu.cn/other', 'not a url']) {
      expect(() => loadFeishuBotConfig({ BOSS_FEISHU_BOT_WEBHOOK: bad })).toThrow(/BOSS_FEISHU_BOT_WEBHOOK/);
    }
  });

  it('never echoes the webhook token in configuration errors', () => {
    expect(() => loadFeishuBotConfig({ BOSS_FEISHU_BOT_WEBHOOK: 'https://example.com/secret-token' })).not.toThrow(/secret-token/);
  });

  it.each(['0', '-1', 'NaN', 'Infinity', '1.5', '2147483648', ''])('rejects invalid timeout %j without echoing it', timeout => {
    expect(() => loadFeishuBotConfig({ BOSS_FEISHU_BOT_WEBHOOK: HOOK, BOSS_FEISHU_TIMEOUT_MS: timeout }))
      .toThrow('Invalid configuration: BOSS_FEISHU_TIMEOUT_MS');
  });

  it.each([
    'https://user:password@open.feishu.cn/open-apis/bot/v2/hook/x',
    'https://open.feishu.cn:8443/open-apis/bot/v2/hook/x',
    'https://open.feishu.cn/open-apis/bot/v2/hook/',
    'https://open.feishu.cn/open-apis/bot/v2/hook/x/extra',
    'https://open.feishu.cn/open-apis/bot/v2/hook/x?token=private',
    'https://open.feishu.cn/open-apis/bot/v2/hook/x#private',
  ])('rejects an invalid webhook shape %j', webhook => {
    expect(() => loadFeishuBotConfig({ BOSS_FEISHU_BOT_WEBHOOK: webhook })).toThrow('Invalid configuration: BOSS_FEISHU_BOT_WEBHOOK');
  });
});

describe('signFeishu', () => {
  it('signs timestamp and secret as Feishu documents', () => {
    const expected = createHmac('sha256', '1700000000\nmy-secret').update('').digest('base64');
    expect(signFeishu(1_700_000_000, 'my-secret')).toBe(expected);
  });
});

describe('FeishuBot.send', () => {
  const now = () => new Date('2026-11-10T01:00:00Z');

  it('posts an interactive card with a signature and reports success', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const bot = new FeishuBot({ webhook: HOOK, secret: 'my-secret', timeoutMs: 1000 }, async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return json(200, { code: 0, msg: 'success', data: {} });
    }, now);
    expect(await bot.send(card)).toEqual({ status: 'sent' });
    expect(calls[0]!.url).toBe(HOOK);
    expect(calls[0]!.body).toEqual({ msg_type: 'interactive', card, timestamp: '1794272400', sign: signFeishu(1_794_272_400, 'my-secret') });
  });

  it('omits the signature when no secret is set', async () => {
    let body: Record<string, unknown> = {};
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return json(200, { StatusCode: 0, StatusMessage: 'success' });
    }, now);
    expect(await bot.send(card)).toEqual({ status: 'sent' });
    expect(body).toEqual({ msg_type: 'interactive', card });
  });

  it('retries rate limits and server errors, and fails on configuration errors', async () => {
    const reply = (status: number, body: unknown) => new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => json(status, body), now);
    expect(await reply(200, { code: 11232, msg: 'frequency limited' }).send(card)).toEqual({ status: 'retry', error: 'frequency limited (11232)' });
    expect(await reply(502, {}).send(card)).toEqual({ status: 'retry', error: 'HTTP 502' });
    expect(await reply(200, { code: 19021, msg: 'sign match fail or timestamp is not within one hour from current time' }).send(card))
      .toEqual({ status: 'failed', error: 'sign match fail or timestamp is not within one hour from current time (19021)' });
  });

  it('retries when the connection fails before a request is sent', async () => {
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }, now);
    expect(await bot.send(card)).toEqual({ status: 'retry', error: '连接失败：ECONNREFUSED' });
  });

  it('cancels unused error response bodies so failed requests release their connections', async () => {
    const response = new Response('error body', { status: 429 });
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => response, now);
    expect(await bot.send(card)).toMatchObject({ status: 'retry' });
    expect(response.bodyUsed).toBe(true);
  });

  it.each(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])
    ('retries a definite connection failure: %s', async code => {
      const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
      }, now);
      expect(await bot.send(card)).toEqual({ status: 'retry', error: `连接失败：${code}` });
    });

  it('marks a timed-out request as unknown so it is not sent twice', async () => {
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 20 }, (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }), now);
    expect(await bot.send(card)).toEqual({ status: 'unknown', error: '请求已发出但未收到响应' });
  });

  it.each(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UNRECOGNIZED'])
    ('does not automatically retry an ambiguous transport failure: %s', async code => {
      const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
      }, now);
      expect(await bot.send(card)).toMatchObject({ status: 'unknown' });
    });

  it('times out while reading the response body, even after the headers arrive', async () => {
    vi.useFakeTimers();
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 20 }, async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"code":')); },
    })), now);
    const result = bot.send(card);
    let settled = false;
    void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(20);
    expect(settled).toBe(true);
    expect(await result).toEqual({ status: 'unknown', error: '请求已发出但未收到响应' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not persist a webhook or signing secret echoed by the provider', async () => {
    const bot = new FeishuBot({ webhook: HOOK, secret: 'signing-secret', timeoutMs: 1000 }, async () =>
      json(200, { code: 19021, msg: `invalid ${HOOK} signing-secret` }), now);
    const result = await bot.send(card);
    expect(result).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(result)).not.toMatch(/abc-123|signing-secret/);
  });

  it('does not persist a request signature echoed by the provider', async () => {
    const signature = signFeishu(1_794_272_400, 'example-secret');
    const bot = new FeishuBot({ webhook: HOOK, secret: 'example-secret', timeoutMs: 1000 }, async () =>
      json(200, { code: 19021, msg: `signature rejected: ${signature}` }), now);
    expect(JSON.stringify(await bot.send(card))).not.toContain(signature);
  });

  it('does not follow redirects with the signed message payload', async () => {
    let redirect: RequestRedirect | undefined;
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async (_url, init) => {
      redirect = init?.redirect;
      return new Response(null, { status: 307, headers: { location: 'https://example.com' } });
    }, now);
    expect(await bot.send(card)).toEqual({ status: 'failed', error: 'HTTP 307' });
    expect(redirect).toBe('manual');
  });

  it('rejects a request larger than 20 KiB before sending, counting UTF-8 and the signature', async () => {
    const fetcher = vi.fn(async () => json(200, { code: 0 }));
    const bot = new FeishuBot({ webhook: HOOK, secret: 'example-signature', timeoutMs: 1000 }, fetcher, now);
    expect(await bot.send({ text: '中'.repeat(7_000) })).toEqual({ status: 'failed', error: '消息体超过 20 KB' });
    expect(fetcher).not.toHaveBeenCalled();
    // 卡片本身接近上限时，签名与消息封装也须计入大小。
    const overhead = Buffer.byteLength(JSON.stringify({ msg_type: 'interactive', card: { text: '' }, timestamp: '1794272400', sign: signFeishu(1_794_272_400, 'example-signature') }));
    expect(await bot.send({ text: 'x'.repeat(20 * 1024 - overhead) })).toEqual({ status: 'sent' });
    expect(await bot.send({ text: 'x'.repeat(20 * 1024 - overhead + 1) })).toEqual({ status: 'failed', error: '消息体超过 20 KB' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, { code: '0' }, { code: 1.5 }])('keeps an unrecognized success response unknown: %j', async payload => {
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => json(200, payload), now);
    expect(await bot.send(card)).toMatchObject({ status: 'unknown' });
  });

  it('keeps an unreadable response unknown and omits arbitrary error text', async () => {
    const bot = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => new Response('invalid JSON'), now);
    expect(await bot.send(card)).toMatchObject({ status: 'unknown' });
    const invalidMessage = new FeishuBot({ webhook: HOOK, secret: null, timeoutMs: 1000 }, async () => json(200, { code: 19021, msg: { private: true } }), now);
    expect(await invalidMessage.send(card)).toEqual({ status: 'failed', error: '飞书接口错误 (19021)' });
  });
});
