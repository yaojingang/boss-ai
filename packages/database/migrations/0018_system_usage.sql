-- 业务调用与采集器保留独立工具身份；每个接入源的调用收据只追加。
ALTER TABLE boss.ai_sessions DROP CONSTRAINT ai_sessions_tool_valid;
ALTER TABLE boss.ai_sessions ADD CONSTRAINT ai_sessions_tool_valid CHECK(tool IN ('codex','claude_code','api'));
ALTER TABLE boss.usage_records DROP CONSTRAINT usage_records_bucket_hour;
ALTER TABLE boss.usage_records ADD CONSTRAINT usage_records_bucket_hour CHECK(tool='api' OR date_trunc('hour',bucket_start AT TIME ZONE 'UTC')=bucket_start AT TIME ZONE 'UTC');
CREATE TABLE boss.system_usage (
 org_id uuid NOT NULL REFERENCES boss.orgs(id), source_id uuid NOT NULL,
 external_id varchar(128) NOT NULL CHECK(external_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$'),
 member_id uuid NOT NULL, session_id uuid NOT NULL, request_hash char(64) NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(org_id,source_id,external_id), UNIQUE(org_id,session_id),
 FOREIGN KEY(org_id,source_id) REFERENCES boss.sources(org_id,id),
 FOREIGN KEY(org_id,member_id) REFERENCES boss.members(org_id,id),
 FOREIGN KEY(org_id,session_id) REFERENCES boss.ai_sessions(org_id,id)
);
ALTER TABLE boss.system_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.system_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY system_usage_isolation ON boss.system_usage
 USING(org_id=nullif(current_setting('boss.org_id',true),'')::uuid)
 WITH CHECK(org_id=nullif(current_setting('boss.org_id',true),'')::uuid);
GRANT SELECT,INSERT ON boss.system_usage TO boss_runtime;
