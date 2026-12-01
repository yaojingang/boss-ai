-- 任务、价值评估、员工日报与 LLM 调用记录。

-- 任务：一个成员一天内围绕同一目标的会话集合。group_key 稳定标识推断来源（根会话），便于重算时保留员工的修改。
CREATE TABLE boss.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  member_id uuid NOT NULL,
  local_date date NOT NULL,
  group_key varchar(200) NOT NULL,
  title varchar(200) NOT NULL,
  project varchar(200) NOT NULL,
  type varchar(16),
  status varchar(8) NOT NULL,
  tokens bigint NOT NULL DEFAULT 0,
  cost_minor bigint NOT NULL DEFAULT 0,
  sessions integer NOT NULL DEFAULT 0,
  origin varchar(16) NOT NULL DEFAULT 'inferred',
  private boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tasks_org_id_id_unique UNIQUE (org_id, id),
  CONSTRAINT tasks_group_unique UNIQUE (org_id, member_id, local_date, group_key),
  CONSTRAINT tasks_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT tasks_type_valid CHECK (type IS NULL OR type IN ('客户交付', '商机', '产品能力', '开源资产', '降本', '研发效率', '例行维护', '个人与行政')),
  CONSTRAINT tasks_status_valid CHECK (status IN ('done', 'doing')),
  CONSTRAINT tasks_origin_valid CHECK (origin IN ('inferred', 'edited')),
  CONSTRAINT tasks_counts_nonnegative CHECK (tokens >= 0 AND cost_minor >= 0 AND sessions >= 0)
);
CREATE INDEX tasks_member_date_idx ON boss.tasks (org_id, member_id, local_date);
CREATE INDEX tasks_org_date_idx ON boss.tasks (org_id, local_date);

CREATE TABLE boss.task_sessions (
  org_id uuid NOT NULL,
  task_id uuid NOT NULL,
  session_id uuid NOT NULL,
  CONSTRAINT task_sessions_pkey PRIMARY KEY (task_id, session_id),
  CONSTRAINT task_sessions_task_fk FOREIGN KEY (org_id, task_id) REFERENCES boss.tasks(org_id, id) ON DELETE CASCADE,
  CONSTRAINT task_sessions_session_fk FOREIGN KEY (org_id, session_id) REFERENCES boss.ai_sessions(org_id, id)
);

-- 价值评估：LLM 给出四个维度，Token 效率与总分由代码计算；复核后以复核分为准。
CREATE TABLE boss.value_assessments (
  task_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  model_version varchar(16) NOT NULL,
  dimensions jsonb NOT NULL,
  score smallint NOT NULL,
  grade char(1) NOT NULL,
  reason varchar(300) NOT NULL,
  llm_model varchar(100),
  prompt_version varchar(32),
  assessed_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid,
  reviewed_score smallint,
  reviewed_reason varchar(300),
  reviewed_at timestamptz,
  CONSTRAINT value_assessments_task_fk FOREIGN KEY (org_id, task_id) REFERENCES boss.tasks(org_id, id) ON DELETE CASCADE,
  CONSTRAINT value_assessments_reviewer_fk FOREIGN KEY (org_id, reviewed_by) REFERENCES boss.members(org_id, id),
  CONSTRAINT value_assessments_score_range CHECK (score BETWEEN 0 AND 100 AND (reviewed_score IS NULL OR reviewed_score BETWEEN 0 AND 100)),
  CONSTRAINT value_assessments_grade_valid CHECK (grade IN ('A', 'B', 'C', 'D'))
);

-- 员工日报：草稿由流水线生成；员工修改 ToDo 后不再被覆盖；确认后冻结。
CREATE TABLE boss.daily_digests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  member_id uuid NOT NULL,
  local_date date NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'draft',
  summary varchar(600) NOT NULL,
  todo jsonb NOT NULL,
  todo_edited boolean NOT NULL DEFAULT false,
  source varchar(8) NOT NULL,
  pipeline_version varchar(32) NOT NULL,
  generated_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  CONSTRAINT daily_digests_unique UNIQUE (org_id, member_id, local_date),
  CONSTRAINT daily_digests_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT daily_digests_status_valid CHECK (status IN ('draft', 'confirmed')),
  CONSTRAINT daily_digests_source_valid CHECK (source IN ('llm', 'rules'))
);

-- LLM 调用记录：只存输入摘要哈希、模型、耗时与用量，不存输入原文。
CREATE TABLE boss.llm_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  purpose varchar(32) NOT NULL,
  model varchar(100) NOT NULL,
  prompt_version varchar(32) NOT NULL,
  input_hash char(64) NOT NULL,
  status varchar(16) NOT NULL,
  latency_ms integer NOT NULL,
  prompt_tokens integer,
  completion_tokens integer,
  error varchar(200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT llm_calls_status_valid CHECK (status IN ('succeeded', 'failed'))
);
CREATE INDEX llm_calls_org_time_idx ON boss.llm_calls (org_id, created_at);

ALTER TABLE boss.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_isolation ON boss.tasks
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
ALTER TABLE boss.task_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.task_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY task_sessions_isolation ON boss.task_sessions
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
ALTER TABLE boss.value_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.value_assessments FORCE ROW LEVEL SECURITY;
CREATE POLICY value_assessments_isolation ON boss.value_assessments
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
ALTER TABLE boss.daily_digests ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.daily_digests FORCE ROW LEVEL SECURITY;
CREATE POLICY daily_digests_isolation ON boss.daily_digests
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
ALTER TABLE boss.llm_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.llm_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY llm_calls_isolation ON boss.llm_calls
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

-- 定时任务需要遍历组织；运行时角色只能经该函数读取组织编号与时区，读不到其他字段。
CREATE FUNCTION boss_meta.org_schedules() RETURNS TABLE (id uuid, timezone varchar)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT id, timezone FROM boss.orgs ORDER BY created_at $$;
REVOKE ALL ON FUNCTION boss_meta.org_schedules() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION boss_meta.org_schedules() TO boss_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON boss.tasks, boss.task_sessions, boss.value_assessments TO boss_runtime;
GRANT SELECT, INSERT, UPDATE ON boss.daily_digests TO boss_runtime;
GRANT SELECT, INSERT ON boss.llm_calls TO boss_runtime;
