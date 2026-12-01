-- Skill 注册、运行与主动汇报；凭据由独立角色持有。
ALTER TABLE boss.tasks DROP CONSTRAINT tasks_origin_valid;
ALTER TABLE boss.tasks ADD CONSTRAINT tasks_origin_valid CHECK (origin IN ('inferred','reported','edited'));
CREATE TABLE boss_auth.personal_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  issued_by uuid NOT NULL,
  name varchar(80) NOT NULL,
  prefix varchar(13) NOT NULL,
  digest bytea NOT NULL UNIQUE CHECK (octet_length(digest)=32),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at>created_at),
  revoked_at timestamptz,
  FOREIGN KEY (org_id,member_id) REFERENCES boss.members(org_id,id),
  FOREIGN KEY (org_id,issued_by) REFERENCES boss.members(org_id,id)
);
CREATE INDEX personal_tokens_issuer_idx ON boss_auth.personal_tokens (org_id,issued_by,id);
GRANT SELECT,INSERT ON boss_auth.personal_tokens TO boss_auth_runtime;
GRANT UPDATE (revoked_at) ON boss_auth.personal_tokens TO boss_auth_runtime;

CREATE TABLE boss.skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL,
  source_id uuid NOT NULL, name varchar(80) NOT NULL, version varchar(64) NOT NULL,
  owner_member_id uuid NOT NULL, manifest jsonb NOT NULL, value_tags jsonb NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id,id), UNIQUE (org_id,name),
  FOREIGN KEY (org_id,source_id) REFERENCES boss.sources(org_id,id),
  FOREIGN KEY (org_id,owner_member_id) REFERENCES boss.members(org_id,id)
);
CREATE TABLE boss.reported_tasks (
  org_id uuid NOT NULL, task_id uuid PRIMARY KEY,
  report_key varchar(200), summary varchar(200) NOT NULL, next jsonb NOT NULL DEFAULT '[]', outputs jsonb NOT NULL DEFAULT '[]',
  FOREIGN KEY (org_id,task_id) REFERENCES boss.tasks(org_id,id) ON DELETE CASCADE
);
CREATE TABLE boss.task_report_receipts (
  org_id uuid NOT NULL, member_id uuid NOT NULL, idempotency_key varchar(200) NOT NULL,
  request_hash char(64) NOT NULL, task_id uuid NOT NULL,
  PRIMARY KEY (org_id,member_id,idempotency_key),
  FOREIGN KEY (org_id,member_id) REFERENCES boss.members(org_id,id),
  FOREIGN KEY (org_id,task_id) REFERENCES boss.tasks(org_id,id) ON DELETE RESTRICT
);
CREATE TABLE boss.skill_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, source_id uuid NOT NULL,
  skill_id uuid NOT NULL, version varchar(64) NOT NULL, member_id uuid NOT NULL, session_id uuid,
  project varchar(200) NOT NULL, started_at timestamptz NOT NULL, duration_ms bigint NOT NULL CHECK (duration_ms>=0),
  tokens bigint NOT NULL CHECK (tokens>=0), status varchar(16) NOT NULL CHECK (status IN ('succeeded','failed')),
  result varchar(200) NOT NULL, artifact_refs jsonb NOT NULL DEFAULT '[]', task_id uuid,
  idempotency_key varchar(200) NOT NULL, request_hash char(64) NOT NULL,
  UNIQUE (org_id,source_id,idempotency_key),
  FOREIGN KEY (org_id,source_id) REFERENCES boss.sources(org_id,id),
  FOREIGN KEY (org_id,skill_id) REFERENCES boss.skills(org_id,id),
  FOREIGN KEY (org_id,member_id) REFERENCES boss.members(org_id,id),
  FOREIGN KEY (org_id,session_id) REFERENCES boss.ai_sessions(org_id,id),
  FOREIGN KEY (org_id,task_id) REFERENCES boss.tasks(org_id,id) ON DELETE RESTRICT
);
CREATE INDEX skill_runs_skill_idx ON boss.skill_runs (org_id,skill_id,id);
CREATE INDEX skill_runs_day_idx ON boss.skill_runs (org_id,member_id,started_at);
-- 回执和运行保留任务引用；RESTRICT 直接检查引用，不需要逐行检查父键替代行。
-- 为反向引用检查提供索引，任务批量清理时直接定位运行和回执。
CREATE INDEX skill_runs_task_idx ON boss.skill_runs (org_id,task_id);
CREATE INDEX task_report_receipts_task_idx ON boss.task_report_receipts (org_id,task_id);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['skills','reported_tasks','task_report_receipts','skill_runs'] LOOP
    EXECUTE format('ALTER TABLE boss.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE boss.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format($p$CREATE POLICY %I ON boss.%I USING (org_id=nullif(current_setting('boss.org_id',true),'')::uuid) WITH CHECK (org_id=nullif(current_setting('boss.org_id',true),'')::uuid)$p$,t||'_isolation',t);
  END LOOP;
END $$;
GRANT SELECT,INSERT ON boss.skills,boss.skill_runs,boss.reported_tasks,boss.task_report_receipts TO boss_runtime;
GRANT UPDATE (version,owner_member_id,manifest,value_tags,status,updated_at) ON boss.skills TO boss_runtime;
GRANT UPDATE (task_id) ON boss.skill_runs TO boss_runtime;
GRANT UPDATE (report_key,summary,next,outputs) ON boss.reported_tasks TO boss_runtime;

-- 复核历史同样保留任务引用，并使用直接删除限制。
ALTER TABLE boss.assessment_reviews DROP CONSTRAINT assessment_reviews_org_id_task_id_fkey;
ALTER TABLE boss.assessment_reviews ADD CONSTRAINT assessment_reviews_org_id_task_id_fkey
  FOREIGN KEY (org_id,task_id) REFERENCES boss.tasks(org_id,id) ON DELETE RESTRICT;
