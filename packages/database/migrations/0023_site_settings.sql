-- 站点级管理后台路径配置：按组织隔离并强制 RLS；同时通过只读 SECURITY DEFINER 函数向网关、OIDC 与推送提供当前生效路径。
CREATE TABLE boss.site_settings (
  org_id uuid PRIMARY KEY REFERENCES boss.orgs(id),
  admin_path varchar(128) NOT NULL DEFAULT '/',
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT site_settings_updated_by_fk FOREIGN KEY (org_id, updated_by) REFERENCES boss.members(org_id, id),
  CONSTRAINT site_settings_admin_path_valid CHECK (
    admin_path = '/'
    OR (
      admin_path ~ '^/[a-z0-9][a-z0-9_-]{0,31}(/[a-z0-9][a-z0-9_-]{0,31}){0,2}$'
      AND split_part(admin_path, '/', 2) NOT IN ('api', 'v1', 'hooks', 'assets', 'downloads', 'help', 'healthz', 'readyz')
    )
  )
);

ALTER TABLE boss.site_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.site_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY site_settings_isolation ON boss.site_settings
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON boss.site_settings TO boss_runtime;

CREATE FUNCTION boss_meta.site_admin_path() RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT admin_path FROM boss.site_settings ORDER BY updated_at DESC, org_id LIMIT 1 $$;
REVOKE ALL ON FUNCTION boss_meta.site_admin_path() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION boss_meta.site_admin_path() TO boss_runtime;
