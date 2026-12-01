-- 账号、会话、授权与审计。
-- 凭据放在 boss_auth，由独立的 boss_auth_runtime 角色访问；业务运行时角色无权读取，凭据角色也读不到业务表。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'boss_auth_runtime') THEN
    CREATE ROLE boss_auth_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSIF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'boss_auth_runtime'
      AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'Existing boss_auth_runtime role has unsafe attributes';
  END IF;
END $$;

CREATE SCHEMA boss_auth;
REVOKE ALL ON SCHEMA boss_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA boss_auth TO boss_auth_runtime;

-- 登录账号：一个成员至多一个账号；邮箱全局唯一（不区分大小写）。密码只存 scrypt 摘要。
CREATE TABLE boss_auth.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  email varchar(320) NOT NULL,
  password_hash text NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'active',
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_member_unique UNIQUE (member_id),
  CONSTRAINT accounts_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT accounts_status_valid CHECK (status IN ('active', 'disabled')),
  CONSTRAINT accounts_failed_attempts_nonnegative CHECK (failed_attempts >= 0)
);
CREATE UNIQUE INDEX accounts_email_unique ON boss_auth.accounts (lower(email));

-- 会话：令牌与 CSRF 令牌只存 SHA-256 摘要。
CREATE TABLE boss_auth.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES boss_auth.accounts(id),
  token_digest bytea NOT NULL,
  csrf_digest bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT sessions_token_digest_unique UNIQUE (token_digest),
  CONSTRAINT sessions_digest_length CHECK (octet_length(token_digest) = 32 AND octet_length(csrf_digest) = 32)
);
CREATE INDEX sessions_active_account_idx ON boss_auth.sessions (account_id) WHERE revoked_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON boss_auth.accounts, boss_auth.sessions TO boss_auth_runtime;

-- 授权：角色由代码登记；员工角色对每个在职成员隐含生效，不需要授权行。
CREATE TABLE boss.grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  member_id uuid NOT NULL,
  role_code varchar(32) NOT NULL,
  scope_kind varchar(16) NOT NULL,
  department_id uuid,
  valid_until timestamptz,
  revoked_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grants_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT grants_department_fk FOREIGN KEY (org_id, department_id) REFERENCES boss.departments(org_id, id),
  CONSTRAINT grants_creator_fk FOREIGN KEY (org_id, created_by) REFERENCES boss.members(org_id, id),
  CONSTRAINT grants_role_valid CHECK (role_code IN ('department_lead', 'boss', 'system_admin')),
  CONSTRAINT grants_scope_matches_role CHECK (
    (role_code = 'department_lead' AND scope_kind = 'department' AND department_id IS NOT NULL)
    OR (role_code IN ('boss', 'system_admin') AND scope_kind = 'org' AND department_id IS NULL)
  )
);
CREATE INDEX grants_member_active_idx ON boss.grants (org_id, member_id) WHERE revoked_at IS NULL;

-- 审计：只追加，运行时角色不能修改或删除。
CREATE TABLE boss.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  actor_member_id uuid,
  action varchar(64) NOT NULL,
  target_kind varchar(32) NOT NULL,
  target_id uuid,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_events_actor_fk FOREIGN KEY (org_id, actor_member_id) REFERENCES boss.members(org_id, id)
);
CREATE INDEX audit_events_org_time_idx ON boss.audit_events (org_id, occurred_at DESC);

ALTER TABLE boss.grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.grants FORCE ROW LEVEL SECURITY;
CREATE POLICY grants_isolation ON boss.grants
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

ALTER TABLE boss.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_events_isolation ON boss.audit_events
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON boss.grants TO boss_runtime;
GRANT SELECT, INSERT ON boss.audit_events TO boss_runtime;
