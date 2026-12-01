-- 可配置的价值模型版本；正文不可变，状态切换在组织事务锁内完成。
CREATE TABLE boss.value_models (
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 999999999),
  weights jsonb NOT NULL,
  grade_bands jsonb NOT NULL,
  focus_projects jsonb NOT NULL,
  status varchar(8) NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, version),
  FOREIGN KEY (org_id, created_by) REFERENCES boss.members(org_id, id),
  CHECK (jsonb_typeof(weights) = 'object' AND weights ?& ARRAY['business','completion','reuse','strategy','efficiency']
    AND weights - ARRAY['business','completion','reuse','strategy','efficiency'] = '{}'
    AND (weights->>'business')::integer BETWEEN 0 AND 100 AND (weights->>'completion')::integer BETWEEN 0 AND 100
    AND (weights->>'reuse')::integer BETWEEN 0 AND 100 AND (weights->>'strategy')::integer BETWEEN 0 AND 100
    AND (weights->>'efficiency')::integer BETWEEN 0 AND 100
    AND (weights->>'business')::integer + (weights->>'completion')::integer + (weights->>'reuse')::integer + (weights->>'strategy')::integer + (weights->>'efficiency')::integer = 100),
  CHECK (jsonb_typeof(grade_bands) = 'object' AND grade_bands ?& ARRAY['A','B','C'] AND grade_bands - ARRAY['A','B','C'] = '{}'
    AND (grade_bands->>'A')::integer <= 100 AND (grade_bands->>'A')::integer > (grade_bands->>'B')::integer
    AND (grade_bands->>'B')::integer > (grade_bands->>'C')::integer AND (grade_bands->>'C')::integer > 0),
  CHECK (jsonb_typeof(focus_projects) = 'array' AND jsonb_array_length(focus_projects) <= 30)
);
CREATE UNIQUE INDEX value_models_active_unique ON boss.value_models (org_id) WHERE status = 'active';
ALTER TABLE boss.value_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.value_models FORCE ROW LEVEL SECURITY;
CREATE POLICY value_models_isolation ON boss.value_models
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

INSERT INTO boss.value_models (org_id, version, weights, grade_bands, focus_projects, status)
  SELECT id, 1, '{"business":30,"completion":25,"reuse":20,"strategy":15,"efficiency":10}', '{"A":80,"B":60,"C":40}', '[]', 'active' FROM boss.orgs;

-- 每次评估保留所用等级线；新模型发布不会改变已有等级和人工复核的解释。
ALTER TABLE boss.value_assessments ADD COLUMN grade_bands jsonb NOT NULL DEFAULT '{"A":80,"B":60,"C":40}';
GRANT SELECT, INSERT ON boss.value_models TO boss_runtime;
GRANT UPDATE (status) ON boss.value_models TO boss_runtime;
