-- 猎看调用原始账本与拉取收据；本机汇总保持独立，避免同一次调用重复计费。
CREATE TABLE boss.liekan_calls (
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  source_id uuid NOT NULL,
  external_id varchar(200) NOT NULL,
  member_id uuid,
  member_email varchar(320) NOT NULL,
  model varchar(100) NOT NULL,
  occurred_at timestamptz NOT NULL,
  input bigint NOT NULL CHECK (input>=0), output bigint NOT NULL CHECK (output>=0),
  cache_read bigint NOT NULL CHECK (cache_read>=0), cache_write bigint NOT NULL CHECK (cache_write>=0),
  cost_minor bigint NOT NULL CHECK (cost_minor>=0),
  request_hash char(64) NOT NULL,
  PRIMARY KEY (org_id,source_id,external_id),
  FOREIGN KEY (org_id,source_id) REFERENCES boss.sources(org_id,id),
  FOREIGN KEY (org_id,member_id) REFERENCES boss.members(org_id,id)
);
CREATE INDEX liekan_calls_member_time ON boss.liekan_calls(org_id,member_id,occurred_at,model);
CREATE TABLE boss.liekan_pulls (
  org_id uuid NOT NULL REFERENCES boss.orgs(id), source_id uuid NOT NULL,
  local_date date NOT NULL, status varchar(16) NOT NULL CHECK (status IN ('running','complete','failed')),
  lease_id uuid NOT NULL, lease_until timestamptz NOT NULL,
  calls integer NOT NULL DEFAULT 0, finished_at timestamptz,
  PRIMARY KEY(org_id,source_id,local_date),
  FOREIGN KEY(org_id,source_id) REFERENCES boss.sources(org_id,id)
);
CREATE TABLE boss.liekan_deliveries (
  org_id uuid NOT NULL REFERENCES boss.orgs(id), source_id uuid NOT NULL,
  external_id varchar(200) NOT NULL, request_hash char(64) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(org_id,source_id,external_id),
  FOREIGN KEY(org_id,source_id) REFERENCES boss.sources(org_id,id)
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['liekan_calls','liekan_pulls','liekan_deliveries'] LOOP
    EXECUTE format('ALTER TABLE boss.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE boss.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format($p$CREATE POLICY %I ON boss.%I USING (org_id=nullif(current_setting('boss.org_id',true),'')::uuid) WITH CHECK (org_id=nullif(current_setting('boss.org_id',true),'')::uuid)$p$,t||'_isolation',t);
  END LOOP;
END $$;
GRANT SELECT,INSERT ON boss.liekan_calls,boss.liekan_deliveries TO boss_runtime;
GRANT SELECT,INSERT,UPDATE ON boss.liekan_pulls TO boss_runtime;
-- 统一产出表承接 Git 与猎看业务产出；保留既有成员、任务和组织约束。
ALTER TABLE boss.artifacts DROP CONSTRAINT artifacts_org_id_source_id_fkey;
ALTER TABLE boss.artifacts ADD FOREIGN KEY(org_id,source_id) REFERENCES boss.sources(org_id,id);
ALTER TABLE boss.artifacts DROP CONSTRAINT artifacts_kind_check;
ALTER TABLE boss.artifacts ADD CHECK(kind IN ('commit','pr','collection','report','publish'));
-- OIDC 主体首次绑定现有账号后保持稳定，后续邮箱变更不转移账号。
CREATE TABLE boss_auth.oidc_identities (
  issuer varchar(1000) NOT NULL, subject varchar(255) NOT NULL,
  account_id uuid NOT NULL REFERENCES boss_auth.accounts(id),
  PRIMARY KEY(issuer,subject), UNIQUE(issuer,account_id)
);
GRANT SELECT,INSERT ON boss_auth.oidc_identities TO boss_auth_runtime;
