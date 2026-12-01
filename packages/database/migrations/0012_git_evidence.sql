-- Git 接入、提交与 PR 产出、成员外部身份及任务证据。原始 Webhook 与代码不落库。
CREATE TABLE boss.git_sources (
  source_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  provider varchar(16) NOT NULL CHECK (provider IN ('github','gitee')),
  repository varchar(200) NOT NULL,
  project varchar(200) NOT NULL CHECK (length(btrim(project)) > 0),
  UNIQUE (org_id, source_id),
  UNIQUE (org_id, provider, repository),
  FOREIGN KEY (org_id, source_id) REFERENCES boss.sources(org_id, id)
);
CREATE TABLE boss.git_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  source_id uuid NOT NULL,
  external_id varchar(200) NOT NULL,
  request_hash char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_id, external_id),
  FOREIGN KEY (org_id, source_id) REFERENCES boss.git_sources(org_id, source_id)
);
CREATE TABLE boss.member_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  kind varchar(32) NOT NULL CHECK (kind IN ('git_email','tool_account')),
  value varchar(320) NOT NULL,
  UNIQUE (org_id, kind, value),
  FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id)
);
CREATE TABLE boss.artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  source_id uuid NOT NULL,
  member_id uuid,
  kind varchar(16) NOT NULL CHECK (kind IN ('commit','pr')),
  ref varchar(128) NOT NULL,
  url varchar(600) NOT NULL,
  title varchar(200) NOT NULL,
  project varchar(200) NOT NULL,
  author_email varchar(320),
  author_account varchar(100),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, source_id, kind, ref),
  FOREIGN KEY (org_id, source_id) REFERENCES boss.git_sources(org_id, source_id),
  FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id)
);
CREATE INDEX artifacts_member_time_idx ON boss.artifacts (org_id, member_id, occurred_at, project);
CREATE INDEX artifacts_source_idx ON boss.artifacts (org_id, source_id, id);
CREATE INDEX artifacts_pending_idx ON boss.artifacts (org_id, source_id, id) WHERE member_id IS NULL;
CREATE TABLE boss.task_artifacts (
  org_id uuid NOT NULL,
  task_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  PRIMARY KEY (org_id, task_id, artifact_id),
  FOREIGN KEY (org_id, task_id) REFERENCES boss.tasks(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, artifact_id) REFERENCES boss.artifacts(org_id, id)
);
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['git_sources','git_deliveries','member_identities','artifacts','task_artifacts'] LOOP
    EXECUTE format('ALTER TABLE boss.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE boss.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format($policy$CREATE POLICY %I ON boss.%I USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid) WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)$policy$, table_name || '_isolation', table_name);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON boss.git_sources, boss.git_deliveries, boss.member_identities, boss.artifacts, boss.task_artifacts TO boss_runtime;
GRANT UPDATE (member_id) ON boss.artifacts TO boss_runtime;
