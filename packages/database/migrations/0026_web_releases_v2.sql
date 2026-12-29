-- 前端页面远程发布 v2：支持人类可读发布号、预览/切流/归档状态机、Git 元数据、清单快照、幂等键与安全清理标记。
ALTER TABLE boss.web_releases
  ADD COLUMN release_no varchar(40),
  ADD COLUMN status varchar(16) NOT NULL DEFAULT 'archived',
  ADD COLUMN git_commit varchar(64) NOT NULL DEFAULT '',
  ADD COLUMN git_branch varchar(120) NOT NULL DEFAULT '',
  ADD COLUMN affected_pages text[] NOT NULL DEFAULT '{}',
  ADD COLUMN manifest jsonb NOT NULL DEFAULT '{"files":[]}'::jsonb,
  ADD COLUMN idempotency_key varchar(64),
  ADD COLUMN idempotency_digest char(64),
  ADD COLUMN promoted_at timestamptz,
  ADD COLUMN promoted_by uuid,
  ADD COLUMN pruned_at timestamptz;

DO $$
DECLARE
  org_row record;
BEGIN
  FOR org_row IN SELECT id FROM boss_meta.org_schedules() LOOP
    PERFORM set_config('boss.org_id', org_row.id::text, true);
    UPDATE boss.web_releases
       SET release_no = 'WEB-LEGACY-' || substr(replace(id::text, '-', ''), 1, 8),
           status = CASE WHEN active THEN 'active' ELSE 'archived' END,
           promoted_at = CASE WHEN active THEN created_at ELSE NULL END,
           promoted_by = CASE WHEN active THEN published_by ELSE NULL END
     WHERE release_no IS NULL;
  END LOOP;
END $$;

ALTER TABLE boss.web_releases
  ALTER COLUMN release_no SET NOT NULL,
  ADD CONSTRAINT web_releases_release_no_valid CHECK (release_no ~ '^WEB-(?:[0-9]{8}-[0-9]{6}-[a-f0-9]{4,8}|LEGACY-[a-f0-9]{8})$'),
  ADD CONSTRAINT web_releases_status_valid CHECK (status IN ('staged', 'active', 'archived')),
  ADD CONSTRAINT web_releases_active_status_sync CHECK (active = (status = 'active')),
  ADD CONSTRAINT web_releases_idempotency_digest_valid CHECK (idempotency_digest IS NULL OR idempotency_digest ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT web_releases_promoter_fk FOREIGN KEY (org_id, promoted_by) REFERENCES boss.members(org_id, id);

CREATE UNIQUE INDEX web_releases_org_release_no_unique ON boss.web_releases (org_id, release_no);
CREATE UNIQUE INDEX web_releases_org_idempotency_unique ON boss.web_releases (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX web_releases_org_status_idx ON boss.web_releases (org_id, status, created_at DESC);
