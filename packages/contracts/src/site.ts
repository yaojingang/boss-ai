import { z } from 'zod';

export const RESERVED_ADMIN_PREFIXES = ['api', 'v1', 'hooks', 'assets', 'downloads', 'help', 'healthz', 'readyz'] as const;

const SEGMENT = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** 规范化管理后台路径前缀：保留 '/' 或 '/seg1[/seg2[/seg3]]'，禁止保留前缀与尾部斜杠。 */
export function normalizeAdminPath(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed === '/') return '/';
  const withoutTrailing = trimmed.replace(/\/+$/, '');
  if (!withoutTrailing.startsWith('/')) return null;
  const segments = withoutTrailing.slice(1).split('/');
  if (segments.length < 1 || segments.length > 3) return null;
  if ((RESERVED_ADMIN_PREFIXES as readonly string[]).includes(segments[0]!)) return null;
  if (!segments.every(segment => SEGMENT.test(segment))) return null;
  return `/${segments.join('/')}`;
}

export const adminPathSchema = z.string().max(128).transform((value, ctx) => {
  const normalized = normalizeAdminPath(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'INVALID_ADMIN_PATH' });
    return z.NEVER;
  }
  return normalized;
});

export const updateSiteSettingsSchema = z.object({
  adminPath: adminPathSchema,
}).strict();

export type UpdateSiteSettingsInput = z.infer<typeof updateSiteSettingsSchema>;

export interface SiteSettingsView {
  readonly adminPath: string;
  readonly locked: boolean;
}

/** 拼接带后台路径前缀的完整 URL 或站内路径。 */
export function buildAdminUrl(origin: string, adminPath: string, subPath: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const prefix = adminPath === '/' ? '' : adminPath.replace(/\/+$/, '');
  if (subPath === '') return `${cleanOrigin}${prefix || (cleanOrigin ? '' : '/')}`;
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return `${cleanOrigin}${prefix}${cleanSub}`;
}

/** 判断请求路径是否命中当前生效的后台路径前缀。 */
export function matchAdminPath(requestPath: string, adminPath: string): boolean {
  if (adminPath === '/') return true;
  return requestPath === adminPath || requestPath.startsWith(`${adminPath}/`);
}
