-- 迟到或待认领证据按业务日登记重评需求，复用既有系统队列。
-- 保留单调递增的 revision 与已处理版本，避免并发评估覆盖新证据或复用旧版本。
CREATE TABLE boss.evidence_refreshes (
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  local_date date NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  processed_revision bigint NOT NULL DEFAULT 0 CHECK (processed_revision >= 0 AND processed_revision <= revision),
  PRIMARY KEY (org_id, member_id, local_date),
  FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id)
);
CREATE INDEX evidence_refreshes_date_idx ON boss.evidence_refreshes (org_id, local_date, member_id);
ALTER TABLE boss.evidence_refreshes ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.evidence_refreshes FORCE ROW LEVEL SECURITY;
CREATE POLICY evidence_refreshes_isolation ON boss.evidence_refreshes
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT ON boss.evidence_refreshes TO boss_runtime;
GRANT UPDATE (revision, processed_revision) ON boss.evidence_refreshes TO boss_runtime;
