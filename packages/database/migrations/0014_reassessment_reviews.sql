-- 复核记录追加保存；旧数据仅保留已知的最后一次复核，未知的前值与时间保持空值。
CREATE TABLE boss.assessment_reviews (
  org_id uuid NOT NULL,
  task_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  reviewer_id uuid,
  from_score smallint CHECK (from_score BETWEEN 0 AND 100),
  to_score smallint NOT NULL CHECK (to_score BETWEEN 0 AND 100),
  reason varchar(300),
  model_version varchar(16) NOT NULL,
  grade_bands jsonb NOT NULL,
  created_at timestamptz,
  legacy boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, task_id, revision),
  FOREIGN KEY (org_id, task_id) REFERENCES boss.tasks(org_id, id),
  FOREIGN KEY (org_id, reviewer_id) REFERENCES boss.members(org_id, id),
  CHECK (legacy OR (reviewer_id IS NOT NULL AND from_score IS NOT NULL AND reason IS NOT NULL AND created_at IS NOT NULL))
);
INSERT INTO boss.assessment_reviews (org_id, task_id, revision, reviewer_id, to_score, reason, model_version, grade_bands, created_at, legacy)
  SELECT org_id, task_id, 1, reviewed_by, reviewed_score, reviewed_reason, model_version, grade_bands, reviewed_at, true
  FROM boss.value_assessments WHERE reviewed_score IS NOT NULL;
ALTER TABLE boss.assessment_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.assessment_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY assessment_reviews_isolation ON boss.assessment_reviews
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT ON boss.assessment_reviews TO boss_runtime;

-- 请求和配置快照保存在数据库，后台队列按游标继续执行。
CREATE TABLE boss.reassessment_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  requester_id uuid NOT NULL,
  date_from date NOT NULL,
  date_to date NOT NULL,
  model_snapshot jsonb NOT NULL CHECK (jsonb_typeof(model_snapshot) = 'object'),
  targets jsonb NOT NULL CHECK (jsonb_typeof(targets) = 'array' AND jsonb_array_length(targets) <= 20000),
  cursor integer NOT NULL DEFAULT 0 CHECK (cursor >= 0 AND cursor <= jsonb_array_length(targets)),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  status varchar(16) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','limited','failed')),
  updated_tasks integer NOT NULL DEFAULT 0 CHECK (updated_tasks >= 0),
  skipped integer NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  last_error varchar(100),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, requester_id) REFERENCES boss.members(org_id, id),
  CHECK (date_to >= date_from AND date_to - date_from <= 30)
);
CREATE UNIQUE INDEX reassessment_runs_active_unique ON boss.reassessment_runs (org_id) WHERE status IN ('queued','running');
CREATE INDEX reassessment_runs_recent_idx ON boss.reassessment_runs (org_id, created_at DESC);
ALTER TABLE boss.reassessment_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.reassessment_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY reassessment_runs_isolation ON boss.reassessment_runs
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT ON boss.reassessment_runs TO boss_runtime;
GRANT UPDATE (cursor, attempts, status, updated_tasks, skipped, failed, last_error, finished_at) ON boss.reassessment_runs TO boss_runtime;

-- 预算预留与最终调用日志分别追加，未完成的请求继续占用当天额度。
CREATE TABLE boss.llm_call_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX llm_call_reservations_org_time_idx ON boss.llm_call_reservations (org_id, created_at);
ALTER TABLE boss.llm_call_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.llm_call_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY llm_call_reservations_isolation ON boss.llm_call_reservations
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT ON boss.llm_call_reservations TO boss_runtime;
