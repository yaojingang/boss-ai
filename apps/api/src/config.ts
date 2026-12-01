import { z } from 'zod';
import { isAbsolute } from 'node:path';

const HOSTS = ['127.0.0.1', '::1', 'localhost', '0.0.0.0'] as const;
const urlWith = (protocols: readonly string[]) => z.string().refine(value => {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
});
const postgresUrl = urlWith(['postgres:', 'postgresql:']);

const schema = z.object({
  BOSS_DATABASE_URL: postgresUrl,
  BOSS_REDIS_URL: urlWith(['redis:', 'rediss:']),
  // 开发监听回环地址；生产容器监听容器网络，由 Nginx 提供公网入口。
  BOSS_API_HOST: z.enum(HOSTS).default('127.0.0.1'),
  BOSS_API_PORT: z.coerce.number().int().min(1).max(65535).default(18600),
});

const apiSchema = schema.extend({
  // 凭据使用独立数据库账号与连接池，业务账号无权读取。
  BOSS_AUTH_DATABASE_URL: postgresUrl,
  // 只有显式写 false 才关闭 Secure Cookie（仅限本机 HTTP 开发）。
  BOSS_COOKIE_SECURE: z.string().optional(),
  BOSS_SESSION_HOURS: z.coerce.number().int().min(1).max(720).default(8),
  BOSS_SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(43_200).default(30),
  // 本机 HTTP 开发专用：一次登录保留 400 天（浏览器 Cookie 上限）。只接受与 BOSS_COOKIE_SECURE=false 同时使用。
  BOSS_LOCAL_SESSION_PERSISTENCE: z.string().optional(),
  BOSS_LOCAL_COLLECTOR_HOME: z.string().refine(isAbsolute).optional(),
  NODE_ENV: z.string().optional(),
}).refine(value => value.BOSS_LOCAL_SESSION_PERSISTENCE !== 'true' || value.BOSS_COOKIE_SECURE === 'false', {
  path: ['BOSS_LOCAL_SESSION_PERSISTENCE'],
}).refine(value => !value.BOSS_LOCAL_COLLECTOR_HOME || value.BOSS_COOKIE_SECURE === 'false' && value.NODE_ENV !== 'production', {
  path: ['BOSS_LOCAL_COLLECTOR_HOME'],
});

const LOCAL_PERSISTENT_MS = 400 * 24 * 3600_000;

export interface AppConfig {
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly host: (typeof HOSTS)[number];
  readonly port: number;
}

export interface ApiConfig extends AppConfig {
  readonly authDatabaseUrl: string;
  readonly cookieSecure: boolean;
  readonly localCollectorHome: string | null;
  readonly session: { readonly absoluteMs: number; readonly idleMs: number };
}

/** 校验失败只报配置项名称，不回显取值，避免把连接串里的密码写进日志。 */
function parseEnv<T extends z.ZodType>(schemaToUse: T, env: Readonly<Record<string, string | undefined>>): z.infer<T> {
  const parsed = schemaToUse.safeParse(env);
  if (!parsed.success) {
    const keys = [...new Set(parsed.error.issues.map(issue => String(issue.path[0])))];
    throw new Error(`Invalid configuration: ${keys.join(', ')}`);
  }
  return parsed.data;
}

/** worker 使用：不需要凭据库连接。 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  checkProduction(env);
  const value = parseEnv(schema, env);
  return { databaseUrl: value.BOSS_DATABASE_URL, redisUrl: value.BOSS_REDIS_URL, host: value.BOSS_API_HOST, port: value.BOSS_API_PORT };
}

export function loadApiConfig(env: Readonly<Record<string, string | undefined>>): ApiConfig {
  checkProduction(env);
  const value = parseEnv(apiSchema, env);
  return {
    databaseUrl: value.BOSS_DATABASE_URL,
    redisUrl: value.BOSS_REDIS_URL,
    host: value.BOSS_API_HOST,
    port: value.BOSS_API_PORT,
    authDatabaseUrl: value.BOSS_AUTH_DATABASE_URL,
    cookieSecure: value.BOSS_COOKIE_SECURE !== 'false',
    localCollectorHome: value.BOSS_LOCAL_COLLECTOR_HOME ?? null,
    session: value.BOSS_LOCAL_SESSION_PERSISTENCE === 'true'
      ? { absoluteMs: LOCAL_PERSISTENT_MS, idleMs: LOCAL_PERSISTENT_MS }
      : { absoluteMs: value.BOSS_SESSION_HOURS * 3600_000, idleMs: value.BOSS_SESSION_IDLE_MINUTES * 60_000 },
  };
}

function checkProduction(env: Readonly<Record<string, string | undefined>>) {
  const invalid = (name: string): never => { throw new Error(`Invalid configuration: ${name}`); };
  if (env.BOSS_API_HOST === '0.0.0.0' && env.NODE_ENV !== 'production') invalid('BOSS_API_HOST');
  if (env.NODE_ENV !== 'production') return;
  if (env.BOSS_LOCAL_COLLECTOR_HOME) invalid('BOSS_LOCAL_COLLECTOR_HOME');
  if (env.BOSS_COOKIE_SECURE !== 'true') invalid('BOSS_COOKIE_SECURE');
  if (env.BOSS_LOCAL_SESSION_PERSISTENCE === 'true') invalid('BOSS_LOCAL_SESSION_PERSISTENCE');
  try {
    const url = new URL(env.BOSS_PUBLIC_URL ?? '');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') invalid('BOSS_PUBLIC_URL');
  } catch { invalid('BOSS_PUBLIC_URL'); }
}
