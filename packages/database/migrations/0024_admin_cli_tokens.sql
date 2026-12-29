-- 管理员 CLI 令牌表（隔离在 boss_auth，由 boss_auth_runtime 独占访问）及受控删除权限。
CREATE TABLE boss_auth.admin_cli_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  member_id uuid NOT NULL,
  name varchar(80) NOT NULL,
  prefix varchar(16) NOT NULL,
  digest bytea NOT NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT admin_cli_tokens_digest_unique UNIQUE (digest),
  CONSTRAINT admin_cli_tokens_digest_length CHECK (octet_length(digest) = 32),
  CONSTRAINT admin_cli_tokens_member_fk FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT admin_cli_tokens_name_nonempty CHECK (length(btrim(name)) > 0),
  CONSTRAINT admin_cli_tokens_scopes_nonempty CHECK (cardinality(scopes) > 0),
  CONSTRAINT admin_cli_tokens_expiry_valid CHECK (expires_at > created_at)
);
CREATE INDEX admin_cli_tokens_org_member_idx ON boss_auth.admin_cli_tokens (org_id, member_id, id);

GRANT SELECT, INSERT, UPDATE ON boss_auth.admin_cli_tokens TO boss_auth_runtime;

-- 受控删除权限：仅允许业务服务在事务内做完零引用与权限核验后清理空部门、空成员及其未使用的空账号；boss.audit_events 保持只追加。
GRANT DELETE ON boss.departments, boss.members TO boss_runtime;
GRANT DELETE ON boss_auth.accounts TO boss_auth_runtime;
