-- 只能由受控迁移命令以库所有者身份执行；应用启动时不执行迁移。
-- boss_runtime 是不可登录的权限角色，登录账号在迁移之外创建并加入该角色。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'boss_runtime') THEN
    CREATE ROLE boss_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSIF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'boss_runtime'
      AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'Existing boss_runtime role has unsafe attributes';
  END IF;
END $$;

-- 运行时就绪检查只能通过该函数读取迁移历史，迁移表本身不对运行时账号开放。
CREATE FUNCTION boss_meta.applied_migrations() RETURNS TABLE (id text, checksum text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ SELECT id, checksum FROM boss_meta.schema_migrations ORDER BY id $$;
REVOKE ALL ON FUNCTION boss_meta.applied_migrations() FROM PUBLIC;
GRANT USAGE ON SCHEMA boss_meta TO boss_runtime;
GRANT EXECUTE ON FUNCTION boss_meta.applied_migrations() TO boss_runtime;

CREATE SCHEMA boss;
REVOKE ALL ON SCHEMA boss FROM PUBLIC;
GRANT USAGE ON SCHEMA boss TO boss_runtime;

-- 组织：运营边界。当前部署只启用一个组织，字段保留以便扩展。
CREATE TABLE boss.orgs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(200) NOT NULL,
  timezone varchar(64) NOT NULL DEFAULT 'Asia/Shanghai',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orgs_name_nonempty CHECK (length(btrim(name)) > 0)
);

CREATE TABLE boss.departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  name varchar(120) NOT NULL,
  parent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT departments_org_id_id_unique UNIQUE (org_id, id),
  CONSTRAINT departments_parent_fk FOREIGN KEY (org_id, parent_id) REFERENCES boss.departments(org_id, id),
  CONSTRAINT departments_name_nonempty CHECK (length(btrim(name)) > 0)
);

-- 成员：人或 Agent 员工；Agent 必须有负责人。
CREATE TABLE boss.members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  kind varchar(16) NOT NULL,
  name varchar(120) NOT NULL,
  email varchar(320),
  department_id uuid,
  owner_member_id uuid,
  status varchar(16) NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT members_org_id_id_unique UNIQUE (org_id, id),
  CONSTRAINT members_department_fk FOREIGN KEY (org_id, department_id) REFERENCES boss.departments(org_id, id),
  CONSTRAINT members_owner_fk FOREIGN KEY (org_id, owner_member_id) REFERENCES boss.members(org_id, id),
  CONSTRAINT members_kind_valid CHECK (kind IN ('human', 'agent')),
  CONSTRAINT members_status_valid CHECK (status IN ('active', 'disabled')),
  CONSTRAINT members_name_nonempty CHECK (length(btrim(name)) > 0),
  CONSTRAINT members_agent_has_owner CHECK (kind = 'human' OR owner_member_id IS NOT NULL)
);
CREATE UNIQUE INDEX members_org_email_unique ON boss.members (org_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX members_org_department_idx ON boss.members (org_id, department_id);

ALTER TABLE boss.orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.orgs FORCE ROW LEVEL SECURITY;
CREATE POLICY orgs_isolation ON boss.orgs
  USING (id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('boss.org_id', true), '')::uuid);

ALTER TABLE boss.departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.departments FORCE ROW LEVEL SECURITY;
CREATE POLICY departments_isolation ON boss.departments
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

ALTER TABLE boss.members ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.members FORCE ROW LEVEL SECURITY;
CREATE POLICY members_isolation ON boss.members
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

GRANT SELECT ON boss.orgs TO boss_runtime;
GRANT SELECT, INSERT, UPDATE ON boss.departments, boss.members TO boss_runtime;
