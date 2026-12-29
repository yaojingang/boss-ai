import { describe, expect, it } from 'vitest';
import { loadApiConfig, loadConfig } from '../src/config.js';

const base = { BOSS_DATABASE_URL: 'postgres://boss_api:secret@127.0.0.1:55432/boss', BOSS_REDIS_URL: 'redis://127.0.0.1:56379' };
const api = { ...base, BOSS_AUTH_DATABASE_URL: 'postgres://boss_auth_api:secret@127.0.0.1:55432/boss' };

describe('loadConfig', () => {
  it('applies loopback defaults', () => {
    expect(loadConfig(base)).toEqual({
      databaseUrl: base.BOSS_DATABASE_URL,
      redisUrl: base.BOSS_REDIS_URL,
      host: '127.0.0.1',
      port: 18600,
      adminPath: '/',
      adminPathLocked: false,
    });
  });

  it('validates optional BOSS_ADMIN_PATH and lock setting', () => {
    expect(loadConfig({ ...base, BOSS_ADMIN_PATH: '/ops-console/', BOSS_ADMIN_PATH_LOCKED: 'true' })).toMatchObject({ adminPath: '/ops-console', adminPathLocked: true });
    expect(() => loadConfig({ ...base, BOSS_ADMIN_PATH: '/api/bad' })).toThrow(/BOSS_ADMIN_PATH/);
  });

  it('accepts an explicit loopback host and port', () => {
    expect(loadConfig({ ...base, BOSS_API_HOST: '::1', BOSS_API_PORT: '18700' })).toMatchObject({ host: '::1', port: 18700 });
  });

  it('refuses to listen on a non-loopback address', () => {
    expect(() => loadConfig({ ...base, BOSS_API_HOST: '0.0.0.0' })).toThrow(/BOSS_API_HOST/);
  });

  it('names missing settings without echoing secret values', () => {
    const attempt = () => loadConfig({ BOSS_DATABASE_URL: 'not a url with secret', BOSS_REDIS_URL: base.BOSS_REDIS_URL });
    expect(attempt).toThrow(/BOSS_DATABASE_URL/);
    expect(attempt).not.toThrow(/secret/);
  });

  it('accepts only postgres and redis URL schemes', () => {
    expect(() => loadConfig({ ...base, BOSS_DATABASE_URL: 'https://example.com/db' })).toThrow(/BOSS_DATABASE_URL/);
    expect(() => loadConfig({ ...base, BOSS_REDIS_URL: 'http://127.0.0.1:6379' })).toThrow(/BOSS_REDIS_URL/);
  });
});

describe('loadApiConfig', () => {
  it('enables local collection only with an absolute directory in local HTTP development', () => {
    expect(loadApiConfig(api).localCollectorHome).toBeNull();
    expect(loadApiConfig({ ...api, BOSS_COOKIE_SECURE: 'false', BOSS_LOCAL_COLLECTOR_HOME: '/tmp/boss-collector' }).localCollectorHome).toBe('/tmp/boss-collector');
    for (const settings of [
      { BOSS_LOCAL_COLLECTOR_HOME: '/tmp/boss-collector' },
      { BOSS_COOKIE_SECURE: 'false', BOSS_LOCAL_COLLECTOR_HOME: 'relative/path' },
      { BOSS_COOKIE_SECURE: 'false', BOSS_LOCAL_COLLECTOR_HOME: '/tmp/boss-collector', NODE_ENV: 'production' },
    ]) expect(() => loadApiConfig({ ...api, ...settings })).toThrow(/BOSS_LOCAL_COLLECTOR_HOME/);
  });
  it('accepts container binding only with production HTTPS settings', () => {
    const production = { ...api, NODE_ENV: 'production', BOSS_API_HOST: '0.0.0.0', BOSS_COOKIE_SECURE: 'true', BOSS_PUBLIC_URL: 'https://boss.example.com' };
    expect(loadApiConfig(production)).toMatchObject({ host: '0.0.0.0', cookieSecure: true });
    for (const changes of [
      { BOSS_COOKIE_SECURE: 'false' }, { BOSS_LOCAL_SESSION_PERSISTENCE: 'true' },
      { BOSS_PUBLIC_URL: 'http://boss.example.com' }, { BOSS_PUBLIC_URL: '' },
      { BOSS_PUBLIC_URL: 'https://private:secret@boss.example.com' },
    ]) {
      expect(() => loadApiConfig({ ...production, ...changes })).toThrow(/Invalid configuration: BOSS_/);
    }
  });
  it('requires a separate credential database URL', () => {
    expect(() => loadApiConfig(base)).toThrow(/BOSS_AUTH_DATABASE_URL/);
  });

  it('defaults to secure cookies and 400-day sliding persistent sessions in both dev and production', () => {
    const days400 = 400 * 24 * 3600_000;
    const hours24 = 24 * 3600_000;
    expect(loadApiConfig(api)).toMatchObject({
      authDatabaseUrl: api.BOSS_AUTH_DATABASE_URL,
      cookieSecure: true,
      session: { absoluteMs: days400, idleMs: days400, sliding: true, renewAfterMs: hours24 },
    });
    const production = { ...api, NODE_ENV: 'production', BOSS_API_HOST: '0.0.0.0', BOSS_COOKIE_SECURE: 'true', BOSS_PUBLIC_URL: 'https://boss.example.com' };
    expect(loadApiConfig(production).session).toEqual({ absoluteMs: days400, idleMs: days400, sliding: true, renewAfterMs: hours24 });
  });

  it('allows disabling persistent sessions via BOSS_SESSION_PERSISTENCE=false', () => {
    expect(loadApiConfig({ ...api, BOSS_SESSION_PERSISTENCE: 'false' }).session).toEqual({
      absoluteMs: 8 * 3600_000,
      idleMs: 30 * 60_000,
      sliding: false,
    });
  });

  it('allows insecure cookies only when explicitly disabled', () => {
    expect(loadApiConfig({ ...api, BOSS_COOKIE_SECURE: 'false' }).cookieSecure).toBe(false);
    expect(loadApiConfig({ ...api, BOSS_COOKIE_SECURE: 'no' }).cookieSecure).toBe(true);
  });

  it('bounds explicit fixed session lifetimes when configured', () => {
    expect(loadApiConfig({ ...api, BOSS_SESSION_HOURS: '12', BOSS_SESSION_IDLE_MINUTES: '60' }).session).toEqual({
      absoluteMs: 12 * 3600_000,
      idleMs: 60 * 60_000,
      sliding: false,
    });
    expect(() => loadApiConfig({ ...api, BOSS_SESSION_HOURS: '1000' })).toThrow(/BOSS_SESSION_HOURS/);
  });

  it('keeps local HTTP sign-ins for 400 days when local persistence is enabled', () => {
    const days400 = 400 * 24 * 3600_000;
    expect(loadApiConfig({ ...api, BOSS_COOKIE_SECURE: 'false', BOSS_LOCAL_SESSION_PERSISTENCE: 'true' }).session).toEqual({
      absoluteMs: days400,
      idleMs: days400,
      sliding: true,
      renewAfterMs: 24 * 3600_000,
    });
  });

  it('refuses local persistence together with secure cookies', () => {
    expect(() => loadApiConfig({ ...api, BOSS_LOCAL_SESSION_PERSISTENCE: 'true' })).toThrow(/BOSS_LOCAL_SESSION_PERSISTENCE/);
  });

  it('falls back to fixed session when persistence is disabled and local persistence is not true', () => {
    expect(loadApiConfig({ ...api, BOSS_COOKIE_SECURE: 'false', BOSS_SESSION_PERSISTENCE: 'false', BOSS_LOCAL_SESSION_PERSISTENCE: 'yes' }).session).toEqual({
      absoluteMs: 8 * 3600_000,
      idleMs: 30 * 60_000,
      sliding: false,
    });
  });
});
