-- AI 会话一句话总结字段（任务总结、状态、后续待办与来源）及组织级总结模型配置表。

ALTER TABLE boss.ai_sessions
  ADD COLUMN task_summary varchar(120),
  ADD COLUMN task_status varchar(8),
  ADD COLUMN next_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN summary_source varchar(16);

ALTER TABLE boss.ai_sessions
  ADD CONSTRAINT ai_sessions_task_status_valid CHECK (task_status IS NULL OR task_status IN ('done', 'doing')),
  ADD CONSTRAINT ai_sessions_summary_source_valid CHECK (summary_source IS NULL OR summary_source IN ('collector_llm', 'collector_rule')),
  ADD CONSTRAINT ai_sessions_next_steps_array CHECK (jsonb_typeof(next_steps) = 'array');

-- 组织级 LLM 总结模型配置：按组织隔离并强制 RLS；API Key 加密存储，不向网页或采集器返回明文。
CREATE TABLE boss.llm_settings (
  org_id uuid PRIMARY KEY REFERENCES boss.orgs(id),
  enabled boolean NOT NULL DEFAULT false,
  base_url varchar(300) NOT NULL DEFAULT '',
  model varchar(120) NOT NULL DEFAULT '',
  api_key_encrypted text,
  api_key_hint varchar(32),
  timeout_ms integer NOT NULL DEFAULT 120000,
  daily_call_limit integer NOT NULL DEFAULT 300,
  collector_summarize_enabled boolean NOT NULL DEFAULT true,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT llm_settings_updated_by_fk FOREIGN KEY (org_id, updated_by) REFERENCES boss.members(org_id, id),
  CONSTRAINT llm_settings_timeout_range CHECK (timeout_ms BETWEEN 5000 AND 300000),
  CONSTRAINT llm_settings_daily_limit_range CHECK (daily_call_limit BETWEEN 1 AND 10000)
);

ALTER TABLE boss.llm_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.llm_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY llm_settings_isolation ON boss.llm_settings
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON boss.llm_settings TO boss_runtime;
