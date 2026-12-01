-- 只保存事件标识与语义载荷摘要；回调 token、表单原文和卡片响应不落回执表。
CREATE TABLE boss.feishu_card_receipts (
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  app_id varchar(128) NOT NULL CHECK (length(app_id) > 0),
  event_id varchar(128) NOT NULL CHECK (length(event_id) > 0),
  request_hash char(64) NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, app_id, event_id)
);
ALTER TABLE boss.feishu_card_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.feishu_card_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY feishu_card_receipts_isolation ON boss.feishu_card_receipts
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT ON boss.feishu_card_receipts TO boss_runtime;
