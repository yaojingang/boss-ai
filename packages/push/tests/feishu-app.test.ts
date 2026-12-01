import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeishuApp, loadFeishuAppConfig, type TokenCache } from '../src/feishu-app.js';

const config = { appId: 'cli_acme', appSecret: 'example-secret', timeoutMs: 1000 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const cache = () => {
  const values = new Map<string, string>();
  const writes: { key: string; ttl: number }[] = [];
  const store: TokenCache = {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value, _mode, ttl) { values.set(key, value); writes.push({ key, ttl }); },
    async del(key) { values.delete(key); },
  };
  return { store, values, writes };
};
const card = { header: { title: { content: 'Acme digest' } }, elements: [] };
afterEach(() => vi.useRealTimers());

describe('Feishu application configuration', () => {
  it('requires both application fields and validates the timeout without echoing values', () => {
    expect(loadFeishuAppConfig({})).toBeNull();
    expect(loadFeishuAppConfig({ BOSS_FEISHU_APP_ID: 'cli_acme', BOSS_FEISHU_APP_SECRET: 'example-secret' })).toEqual(configWithDefault());
    for (const input of [{ BOSS_FEISHU_APP_ID: 'cli_acme' }, { BOSS_FEISHU_APP_SECRET: 'example-secret' }, { BOSS_FEISHU_APP_ID: 'cli_acme', BOSS_FEISHU_APP_SECRET: 'example-secret', BOSS_FEISHU_TIMEOUT_MS: '0' }]) {
      expect(() => loadFeishuAppConfig(input)).toThrow(/Invalid configuration: BOSS_FEISHU_/);
      expect(() => loadFeishuAppConfig(input)).not.toThrow(/example-secret/);
    }
  });
});
const configWithDefault = () => ({ ...config, timeoutMs: 10_000 });

describe('FeishuApp', () => {
  it.each([200, 400])('invalidates a token rejected with business code 99991663 at HTTP %s', async status => {
    const storage = cache();
    let rejected = false;
    let tokens = 0;
    const app = new FeishuApp(config, storage.store, async url => {
      if (url.includes('/oauth/')) { tokens += 1; return json({ code: 0, access_token: `fixture-token-${tokens}`, expires_in: 7200 }); }
      if (!rejected) { rejected = true; return json({ code: 99991663, msg: 'sensitive provider text' }, status); }
      return json({ code: 0, data: { message_id: 'om_acme' } });
    });
    const context = { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' };
    expect(await app.send(card, context)).toMatchObject({ status: 'retry' });
    expect(storage.values.size).toBe(0);
    expect(await app.send(card, context)).toMatchObject({ status: 'sent' });
    expect(tokens).toBe(2);
  });

  it.each([230020, 11233])('retries documented rate-limit business code %s', async code => {
    for (const status of [200, 400]) {
      const app = new FeishuApp(config, cache().store, async url => url.includes('/oauth/')
        ? json({ code: 0, access_token: 'fixture-token', expires_in: 7200 }) : json({ code }, status));
      expect(await app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' })).toMatchObject({ status: 'retry' });
    }
  });
  it('gets an OAuth application token, caches it for expiry minus five minutes and coalesces concurrent requests', async () => {
    const storage = cache();
    const calls: { url: string; init?: RequestInit }[] = [];
    const app = new FeishuApp(config, storage.store, async (url, init) => {
      calls.push({ url, ...(init ? { init } : {}) });
      if (url.includes('/oauth/')) return json({ code: 0, access_token: 'example-access-token', expires_in: 7200 });
      return json({ code: 0, data: { user_list: [{ email: 'a@example.com', user_id: 'ou_acme' }] } });
    });
    const [first, second] = await Promise.all([app.lookupEmails(['a@example.com']), app.lookupEmails(['a@example.com'])]);
    expect(first.get('a@example.com')).toBe('ou_acme');
    expect(second).toEqual(first);
    expect(calls.filter(call => call.url.includes('/oauth/'))).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://accounts.feishu.cn/oauth/v3/token');
    expect(new URLSearchParams(String(calls[0]!.init?.body)).get('client_secret')).toBe(config.appSecret);
    expect(storage.writes[0]!.ttl).toBe(6900);
    expect(storage.writes[0]!.key).not.toContain(config.appSecret);
    expect(calls[1]!.init?.redirect).toBe('manual');
  });

  it('sends a private card with the original outbox UUID and returns the provider message ID', async () => {
    const bodies: Record<string, unknown>[] = [];
    const app = new FeishuApp(config, cache().store, async (url, init) => {
      if (url.includes('/oauth/')) return json({ code: 0, access_token: 'example-token', expires_in: 7200 });
      expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer example-token');
      bodies.push(JSON.parse(String(init?.body)));
      return json({ code: 0, data: { message_id: 'om_acme' } });
    });
    expect(await app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' })).toEqual({ status: 'sent', externalMessageId: 'om_acme' });
    expect(bodies).toEqual([{ receive_id: 'ou_acme', msg_type: 'interactive', content: JSON.stringify(card), uuid: 'e72583cb-d809-4ced-a442-b9e6e3714acc' }]);
  });

  it('refuses to send without a verified recipient and never requests a token', async () => {
    const fetcher = vi.fn();
    const app = new FeishuApp(config, cache().store, fetcher);
    expect(await app.send(card)).toMatchObject({ status: 'failed' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('ignores departed users, rejects unrequested identities and splits directory batches at fifty', async () => {
    const emails = Array.from({ length: 51 }, (_, i) => `staff${i}@example.com`);
    const sizes: number[] = [];
    const app = new FeishuApp(config, cache().store, async (url, init) => {
      if (url.includes('/oauth/')) return json({ code: 0, access_token: 'example-token', expires_in: 7200 });
      const sent = (JSON.parse(String(init?.body)) as { emails: string[] }).emails;
      sizes.push(sent.length);
      return json({ code: 0, data: { user_list: [
        { email: sent[0], user_id: 'ou_active' },
        { email: sent[1], user_id: 'ou_departed', status: { is_resigned: true } },
        { email: 'stranger@example.com', user_id: 'ou_stranger' },
      ] } });
    });
    const users = await app.lookupEmails(emails);
    expect(sizes).toEqual([50, 1]);
    expect(users.size).toBe(2);
    expect(users.has('stranger@example.com')).toBe(false);
    expect(users.has(emails[1]!)).toBe(false);
  });

  it('keeps send timeouts unknown and never leaks provider error contents', async () => {
    vi.useFakeTimers();
    const app = new FeishuApp(config, cache().store, async url => {
      if (url.includes('/oauth/')) return json({ code: 0, access_token: 'example-token', expires_in: 7200 });
      return new Response(new ReadableStream());
    });
    const sent = app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await sent).toMatchObject({ status: 'unknown' });
    const failed = new FeishuApp(config, cache().store, async url => url.includes('/oauth/')
      ? json({ code: 0, access_token: 'example-token', expires_in: 7200 })
      : json({ code: 230002, msg: 'example-secret example-token private@example.com' }));
    const result = await failed.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' });
    expect(result).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(result)).not.toMatch(/example-secret|example-token|private@/);
  });

  it('retries a timed-out token request because no message has been sent yet', async () => {
    vi.useFakeTimers();
    const app = new FeishuApp(config, cache().store, async () => new Response(new ReadableStream()));
    const result = app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({ status: 'retry' });
  });

  it('reuses Redis tokens across app instances and invalidates rejected credentials', async () => {
    const storage = cache();
    let tokenCalls = 0;
    let rejectNext = false;
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/oauth/')) { tokenCalls += 1; return json({ code: 0, access_token: 'example-token', expires_in: 7200 }); }
      if (rejectNext) { rejectNext = false; return json({}, 401); }
      return json({ code: 0, data: { message_id: 'om_acme' } });
    });
    const context = { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' };
    expect(await new FeishuApp(config, storage.store, fetcher).send(card, context)).toMatchObject({ status: 'sent' });
    rejectNext = true;
    expect(await new FeishuApp(config, storage.store, fetcher).send(card, context)).toMatchObject({ status: 'retry' });
    expect(storage.values.size).toBe(0);
    expect(await new FeishuApp(config, storage.store, fetcher).send(card, context)).toMatchObject({ status: 'sent' });
    expect(tokenCalls).toBe(2);
  });

  it.each([429, 502, 307])('classifies HTTP %s without exposing response contents', async status => {
    const app = new FeishuApp(config, cache().store, async url => url.includes('/oauth/')
      ? json({ code: 0, access_token: 'example-token', expires_in: 7200 }) : json({ secret: 'private' }, status));
    expect(await app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' }))
      .toEqual({ status: status === 307 ? 'failed' : 'retry', error: `飞书 HTTP ${status}` });
  });

  it('does not cache credentials that expire within five minutes and rejects malformed token responses', async () => {
    const storage = cache();
    const app = new FeishuApp(config, storage.store, async url => url.includes('/oauth/')
      ? json({ code: 0, access_token: 'short-lived', expires_in: 30 }) : json({ code: 0, data: { message_id: 'om_acme' } }));
    expect(await app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' })).toMatchObject({ status: 'sent' });
    expect(storage.writes).toEqual([]);
    const broken = new FeishuApp(config, storage.store, async () => json({ code: 0, access_token: '', expires_in: 0 }));
    expect(await broken.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' })).toMatchObject({ status: 'failed' });
  });

  it('rejects oversized and unserializable cards before requesting credentials', async () => {
    const fetcher = vi.fn();
    const app = new FeishuApp(config, cache().store, fetcher);
    const context = { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' };
    expect(await app.send({ text: '中'.repeat(11_000) }, context)).toMatchObject({ status: 'failed' });
    const circular: { self?: unknown } = {}; circular.self = circular;
    expect(await app.send(circular, context)).toMatchObject({ status: 'failed' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await app.lookupEmails([])).toEqual(new Map());
  });

  it('cancels an unread HTTP error body instead of leaving the connection occupied', async () => {
    const response = new Response('provider error', { status: 502 });
    const app = new FeishuApp(config, cache().store, async url => url.includes('/oauth/')
      ? json({ code: 0, access_token: 'example-token', expires_in: 7200 }) : response);
    expect(await app.send(card, { id: 'e72583cb-d809-4ced-a442-b9e6e3714acc', recipient: 'ou_acme' })).toMatchObject({ status: 'retry' });
    expect(response.bodyUsed).toBe(true);
  });
});
