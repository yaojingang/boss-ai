import { buildAdminUrl, normalizeAdminPath } from '../../../packages/contracts/src/site.js';

/** 从服务端注入的 meta 读取当前管理后台基准路径；根路径返回 undefined 供 React Router 使用。 */
export function getAdminBasePath(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const content = document.querySelector('meta[name="boss-admin-path"]')?.getAttribute('content');
  if (!content) return undefined;
  const normalized = normalizeAdminPath(content);
  return normalized && normalized !== '/' ? normalized : undefined;
}

export function adminHref(adminPath: string, subPath = '/dashboard'): string {
  return buildAdminUrl('', adminPath, subPath);
}
