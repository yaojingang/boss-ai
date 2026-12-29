-- 扩展 AI 工作台为 Top 20 内置 + 管理员自定义注册表；tool 字段放宽为受控标识符格式，业务层按内置列表与组织注册表校验。
ALTER TABLE boss.ai_sessions DROP CONSTRAINT ai_sessions_tool_valid;
ALTER TABLE boss.ai_sessions ADD CONSTRAINT ai_sessions_tool_valid CHECK (tool ~ '^[a-z][a-z0-9_]{1,31}$');

CREATE TABLE boss.ai_workbenches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  tool_key varchar(32) NOT NULL CHECK (tool_key ~ '^[a-z][a-z0-9_]{1,31}$' AND tool_key <> 'api'),
  name varchar(60) NOT NULL,
  vendor varchar(60) NOT NULL,
  region varchar(16) NOT NULL CHECK (region IN ('global', 'cn')),
  category varchar(16) NOT NULL CHECK (category IN ('cli', 'ide', 'desktop', 'extension')),
  color varchar(16) NOT NULL DEFAULT '#4f46e5',
  preset varchar(24) NOT NULL CHECK (preset IN ('jsonl_generic', 'json_chat', 'sqlite_generic')),
  log_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  file_extensions jsonb NOT NULL DEFAULT '[".jsonl",".json"]'::jsonb,
  docs_url text NOT NULL DEFAULT '',
  changelog_url text NOT NULL DEFAULT '',
  update_mechanism text NOT NULL DEFAULT '',
  connectivity_principle text NOT NULL DEFAULT '',
  models jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES boss.members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_workbenches_org_key_unique UNIQUE (org_id, tool_key)
);

CREATE INDEX ai_workbenches_org_enabled_idx ON boss.ai_workbenches (org_id, enabled, created_at);

ALTER TABLE boss.ai_workbenches ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.ai_workbenches FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_workbenches_org_isolation ON boss.ai_workbenches
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON boss.ai_workbenches TO boss_runtime;
