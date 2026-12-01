-- AI 工作台采集：设备、配对码、设备令牌、会话、按小时的用量与按日汇总。
-- 只保存统计数字、项目名和脱敏截断的首条指令摘要，原始对话不离开员工电脑。

-- 设备：员工电脑上的采集器。业务信息在 boss，令牌摘要在 boss_auth。
CREATE TABLE boss.devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  member_id uuid NOT NULL,
  name varchar(120) NOT NULL,
  platform varchar(32) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  last_sync_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT devices_org_id_id_unique UNIQUE (org_id, id),
  CONSTRAINT devices_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT devices_name_nonempty CHECK (length(btrim(name)) > 0)
);
CREATE INDEX devices_member_idx ON boss.devices (org_id, member_id);

-- 一次性配对码，10 分钟有效，只存摘要。
CREATE TABLE boss_auth.pairing_codes (
  code_digest bytea PRIMARY KEY,
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CONSTRAINT pairing_codes_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT pairing_codes_digest_length CHECK (octet_length(code_digest) = 32)
);

-- 设备令牌：只能写入绑定成员的数据，可在页面吊销。
CREATE TABLE boss_auth.device_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  device_id uuid NOT NULL,
  token_digest bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT device_tokens_digest_unique UNIQUE (token_digest),
  CONSTRAINT device_tokens_device_fk FOREIGN KEY (org_id, device_id) REFERENCES boss.devices(org_id, id),
  CONSTRAINT device_tokens_digest_length CHECK (octet_length(token_digest) = 32)
);

GRANT SELECT, INSERT, UPDATE ON boss_auth.pairing_codes, boss_auth.device_tokens TO boss_auth_runtime;

-- AI 会话：来源工具中的一次会话；子 Agent 会话记录父会话编号，便于归入父任务。
CREATE TABLE boss.ai_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  member_id uuid NOT NULL,
  device_id uuid,
  tool varchar(32) NOT NULL,
  external_id varchar(128) NOT NULL,
  parent_external_id varchar(128),
  project varchar(200) NOT NULL,
  prompt_summary varchar(200),
  turns integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_sessions_org_id_id_unique UNIQUE (org_id, id),
  CONSTRAINT ai_sessions_external_unique UNIQUE (org_id, member_id, tool, external_id),
  CONSTRAINT ai_sessions_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT ai_sessions_device_fk FOREIGN KEY (org_id, device_id) REFERENCES boss.devices(org_id, id),
  CONSTRAINT ai_sessions_tool_valid CHECK (tool IN ('codex', 'claude_code')),
  CONSTRAINT ai_sessions_turns_nonnegative CHECK (turns >= 0),
  CONSTRAINT ai_sessions_time_order CHECK (ended_at >= started_at)
);
CREATE INDEX ai_sessions_member_time_idx ON boss.ai_sessions (org_id, member_id, started_at DESC);

-- 用量：会话 × 模型 × 小时一行；重复上报按最新值覆盖。
CREATE TABLE boss.usage_records (
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  session_id uuid NOT NULL,
  tool varchar(32) NOT NULL,
  model varchar(100) NOT NULL,
  bucket_start timestamptz NOT NULL,
  input bigint NOT NULL,
  output bigint NOT NULL,
  cache_read bigint NOT NULL,
  cache_write bigint NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT usage_records_pkey PRIMARY KEY (org_id, session_id, model, bucket_start),
  CONSTRAINT usage_records_session_fk FOREIGN KEY (org_id, session_id) REFERENCES boss.ai_sessions(org_id, id),
  CONSTRAINT usage_records_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT usage_records_bucket_hour CHECK (date_trunc('hour', bucket_start AT TIME ZONE 'UTC') = bucket_start AT TIME ZONE 'UTC'),
  CONSTRAINT usage_records_counts_nonnegative CHECK (input >= 0 AND output >= 0 AND cache_read >= 0 AND cache_write >= 0)
);
CREATE INDEX usage_records_member_time_idx ON boss.usage_records (org_id, member_id, bucket_start);

-- 按日汇总：由写入流程按“成员 × 业务日”重建；看板与用量页只读这张表。成本单位为分。
CREATE TABLE boss.usage_daily (
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  local_date date NOT NULL,
  tool varchar(32) NOT NULL,
  model varchar(100) NOT NULL,
  project varchar(200) NOT NULL,
  input bigint NOT NULL,
  output bigint NOT NULL,
  cache_read bigint NOT NULL,
  cache_write bigint NOT NULL,
  cost_minor bigint NOT NULL,
  sessions integer NOT NULL,
  CONSTRAINT usage_daily_pkey PRIMARY KEY (org_id, member_id, local_date, tool, model, project),
  CONSTRAINT usage_daily_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id)
);

ALTER TABLE boss.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.devices FORCE ROW LEVEL SECURITY;
CREATE POLICY devices_isolation ON boss.devices
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

ALTER TABLE boss.ai_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.ai_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_sessions_isolation ON boss.ai_sessions
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

ALTER TABLE boss.usage_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.usage_records FORCE ROW LEVEL SECURITY;
CREATE POLICY usage_records_isolation ON boss.usage_records
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

ALTER TABLE boss.usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.usage_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY usage_daily_isolation ON boss.usage_daily
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON boss.devices, boss.ai_sessions, boss.usage_records TO boss_runtime;
GRANT SELECT, INSERT, DELETE ON boss.usage_daily TO boss_runtime;
