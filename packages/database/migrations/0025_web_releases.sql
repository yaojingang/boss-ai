-- 前端页面远程发布历史与活跃槽位记录：按组织隔离并强制 RLS。
CREATE TABLE boss.web_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  sha256 char(64) NOT NULL,
  file_count integer NOT NULL CHECK (file_count > 0 AND file_count <= 500),
  total_bytes integer NOT NULL CHECK (total_bytes > 0 AND total_bytes <= 31457280),
  note varchar(200) NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT false,
  published_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT web_releases_publisher_fk FOREIGN KEY (org_id, published_by) REFERENCES boss.members(org_id, id),
  CONSTRAINT web_releases_sha256_valid CHECK (sha256 ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX web_releases_one_active ON boss.web_releases (org_id) WHERE active;
CREATE INDEX web_releases_org_created_idx ON boss.web_releases (org_id, created_at DESC, id DESC);

ALTER TABLE boss.web_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.web_releases FORCE ROW LEVEL SECURITY;
CREATE POLICY web_releases_isolation ON boss.web_releases
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON boss.web_releases TO boss_runtime;
