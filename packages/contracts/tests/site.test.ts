import { describe, expect, it } from 'vitest';
import { changePasswordSchema } from '../src/members.js';
import { adminPathSchema, buildAdminUrl, matchAdminPath, normalizeAdminPath, updateSiteSettingsSchema } from '../src/site.js';

describe('site admin path contracts', () => {
  it('normalizes valid root and nested admin paths', () => {
    expect(normalizeAdminPath('/')).toBe('/');
    expect(normalizeAdminPath('/console')).toBe('/console');
    expect(normalizeAdminPath('/console/')).toBe('/console');
    expect(normalizeAdminPath(' /ops-7f3a/admin/ ')).toBe('/ops-7f3a/admin');
    expect(adminPathSchema.parse('/internal/boss/v2')).toBe('/internal/boss/v2');
    expect(updateSiteSettingsSchema.parse({ adminPath: '/console/' })).toEqual({ adminPath: '/console' });
  });

  it('rejects reserved prefixes, uppercase, traversal, spaces, and overly deep paths', () => {
    for (const bad of ['', 'console', '/api', '/api/admin', '/v1/test', '/hooks/x', '/assets/a', '/downloads/b', '/help/c', '/healthz', '/readyz', '/Admin', '/../etc', '/a/b/c/d', '/a b', '/-bad']) {
      expect(normalizeAdminPath(bad)).toBeNull();
      expect(adminPathSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('builds URLs and matches request paths consistently', () => {
    expect(buildAdminUrl('https://boss.example.com/', '/', '/overview')).toBe('https://boss.example.com/overview');
    expect(buildAdminUrl('https://boss.example.com', '/ops-7f3a', '/overview')).toBe('https://boss.example.com/ops-7f3a/overview');
    expect(buildAdminUrl('', '/ops-7f3a', '/?login_error=oidc')).toBe('/ops-7f3a/?login_error=oidc');
    expect(buildAdminUrl('https://boss.example.com', '/ops-7f3a', '')).toBe('https://boss.example.com/ops-7f3a');
    expect(matchAdminPath('/anything', '/')).toBe(true);
    expect(matchAdminPath('/ops-7f3a', '/ops-7f3a')).toBe(true);
    expect(matchAdminPath('/ops-7f3a/overview', '/ops-7f3a')).toBe(true);
    expect(matchAdminPath('/ops-7f3a2', '/ops-7f3a')).toBe(false);
    expect(matchAdminPath('/', '/ops-7f3a')).toBe(false);
  });

  it('validates self password changes and rejects reusing the current password', () => {
    expect(changePasswordSchema.safeParse({ currentPassword: 'old password 1', newPassword: 'new password 2' }).success).toBe(true);
    expect(changePasswordSchema.safeParse({ currentPassword: 'same password 1', newPassword: 'same password 1' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ currentPassword: 'old password 1', newPassword: 'short' }).success).toBe(false);
    expect(changePasswordSchema.safeParse({ currentPassword: '', newPassword: 'new password 2' }).success).toBe(false);
  });
});
