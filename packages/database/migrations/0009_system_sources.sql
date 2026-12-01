-- 系统接入与活动事件。凭据只存摘要，由独立的凭据连接池访问。
CREATE TABLE boss.sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  kind varchar(32) NOT NULL CHECK (kind IN ('collector', 'system', 'skill', 'liekan_gateway', 'git', 'feishu')),
  name varchar(120) NOT NULL CHECK (length(btrim(name)) > 0),
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX sources_org_idx ON boss.sources (org_id, id);

CREATE TABLE boss_auth.api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  source_id uuid NOT NULL,
  prefix varchar(13) NOT NULL,
  digest bytea NOT NULL UNIQUE CHECK (octet_length(digest) = 32),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 20),
  allowed_member_ids uuid[] NOT NULL CHECK (cardinality(allowed_member_ids) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz CHECK (expires_at > created_at),
  revoked_at timestamptz,
  FOREIGN KEY (org_id, source_id) REFERENCES boss.sources(org_id, id)
);
CREATE INDEX api_keys_source_idx ON boss_auth.api_keys (org_id, source_id, id);
GRANT SELECT, INSERT ON boss_auth.api_keys TO boss_auth_runtime;
GRANT UPDATE (revoked_at) ON boss_auth.api_keys TO boss_auth_runtime;

CREATE TABLE boss.activity_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  source_id uuid NOT NULL,
  member_id uuid NOT NULL,
  action varchar(80) NOT NULL,
  title varchar(200) NOT NULL,
  project varchar(200) NOT NULL,
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  idempotency_key varchar(200) NOT NULL,
  request_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_id, idempotency_key),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, source_id) REFERENCES boss.sources(org_id, id),
  FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id)
);
CREATE INDEX activity_events_source_idx ON boss.activity_events (org_id, source_id, occurred_at DESC);
CREATE INDEX activity_events_member_idx ON boss.activity_events (org_id, member_id, occurred_at DESC);

ALTER TABLE boss.sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.sources FORCE ROW LEVEL SECURITY;
CREATE POLICY sources_isolation ON boss.sources
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
ALTER TABLE boss.activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.activity_events FORCE ROW LEVEL SECURITY;
CREATE POLICY activity_events_isolation ON boss.activity_events
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT ON boss.sources, boss.activity_events TO boss_runtime;
GRANT UPDATE (last_seen_at) ON boss.sources TO boss_runtime;
