-- 公司目标、关键项目和跨日关键任务，独立于按天生成的工作台账。
CREATE TABLE boss.okr_periods (
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  name varchar(7) NOT NULL CHECK (name ~ '^[2-9][0-9]{3} Q[1-4]$'),
  start_date date NOT NULL, end_date date NOT NULL CHECK (end_date >= start_date),
  PRIMARY KEY (org_id, name)
);
CREATE TABLE boss.okr_objectives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES boss.orgs(id),
  period varchar(7) NOT NULL, title varchar(200) NOT NULL CHECK (length(btrim(title)) > 0),
  level varchar(16) NOT NULL CHECK (level IN ('company','team','personal')), department_id uuid, owner_id uuid NOT NULL,
  aligned_kr_id uuid, status varchar(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','closed','archived')),
  health varchar(16) NOT NULL DEFAULT 'normal' CHECK (health IN ('normal','risk','blocked')), version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  request_id uuid NOT NULL, request_hash char(64) NOT NULL, created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id,id), UNIQUE (org_id,created_by,request_id),
  FOREIGN KEY (org_id,period) REFERENCES boss.okr_periods(org_id,name),
  FOREIGN KEY (org_id,department_id) REFERENCES boss.departments(org_id,id),
  FOREIGN KEY (org_id,owner_id) REFERENCES boss.members(org_id,id),
  FOREIGN KEY (org_id,created_by) REFERENCES boss.members(org_id,id),
  CHECK ((level='company' AND department_id IS NULL) OR (level='team' AND department_id IS NOT NULL) OR level='personal')
);
CREATE TABLE boss.okr_key_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES boss.orgs(id), objective_id uuid NOT NULL,
  title varchar(200) NOT NULL CHECK (length(btrim(title)) > 0), owner_id uuid NOT NULL,
  mode varchar(16) NOT NULL CHECK (mode IN ('up','down','delivery')), unit varchar(16) NOT NULL,
  baseline numeric(14,4) NOT NULL CHECK (abs(baseline)<=1000000000), target numeric(14,4) NOT NULL CHECK (abs(target)<=1000000000), current numeric(14,4) NOT NULL CHECK (abs(current)<=1000000000),
  health varchar(16) NOT NULL DEFAULT 'normal' CHECK (health IN ('normal','risk','blocked')), updated_date date,
  version integer NOT NULL DEFAULT 1 CHECK (version>0), request_id uuid NOT NULL, request_hash char(64) NOT NULL, created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (org_id,id), UNIQUE (org_id,created_by,request_id),
  FOREIGN KEY (org_id,objective_id) REFERENCES boss.okr_objectives(org_id,id),
  FOREIGN KEY (org_id,owner_id) REFERENCES boss.members(org_id,id), FOREIGN KEY (org_id,created_by) REFERENCES boss.members(org_id,id),
  CHECK ((mode='up' AND target>baseline) OR (mode='down' AND target<baseline) OR (mode='delivery' AND baseline=0 AND target=1 AND current IN (0,1)))
);
ALTER TABLE boss.okr_objectives ADD FOREIGN KEY (org_id,aligned_kr_id) REFERENCES boss.okr_key_results(org_id,id);
CREATE TABLE boss.okr_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES boss.orgs(id), kr_id uuid NOT NULL,
  title varchar(200) NOT NULL CHECK (length(btrim(title))>0), department_id uuid, owner_id uuid NOT NULL,
  start_date date NOT NULL, end_date date NOT NULL CHECK (end_date>=start_date), description varchar(2000) NOT NULL DEFAULT '',
  status varchar(16) NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed','cancelled')),
  health varchar(16) NOT NULL DEFAULT 'normal' CHECK (health IN ('normal','risk','blocked')), version integer NOT NULL DEFAULT 1 CHECK(version>0),
  request_id uuid NOT NULL, request_hash char(64) NOT NULL, created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(org_id,id), UNIQUE(org_id,created_by,request_id),
  FOREIGN KEY(org_id,kr_id) REFERENCES boss.okr_key_results(org_id,id), FOREIGN KEY(org_id,department_id) REFERENCES boss.departments(org_id,id),
  FOREIGN KEY(org_id,owner_id) REFERENCES boss.members(org_id,id), FOREIGN KEY(org_id,created_by) REFERENCES boss.members(org_id,id)
);
CREATE TABLE boss.okr_project_members (
  org_id uuid NOT NULL, project_id uuid NOT NULL, member_id uuid NOT NULL,
  PRIMARY KEY(org_id,project_id,member_id),
  FOREIGN KEY(org_id,project_id) REFERENCES boss.okr_projects(org_id,id), FOREIGN KEY(org_id,member_id) REFERENCES boss.members(org_id,id)
);
CREATE TABLE boss.okr_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES boss.orgs(id), project_id uuid NOT NULL,
  title varchar(200) NOT NULL CHECK(length(btrim(title))>0), assignee_id uuid NOT NULL,
  kind varchar(16) NOT NULL CHECK(kind IN ('task','milestone')), start_date date NOT NULL, end_date date NOT NULL CHECK(end_date>=start_date),
  deliverable varchar(2000) NOT NULL DEFAULT '', progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100),
  status varchar(16) NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','doing','blocked','done','cancelled')), note varchar(2000) NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1 CHECK(version>0), request_id uuid NOT NULL, request_hash char(64) NOT NULL, created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(org_id,id), UNIQUE(org_id,project_id,id), UNIQUE(org_id,created_by,request_id),
  FOREIGN KEY(org_id,project_id) REFERENCES boss.okr_projects(org_id,id), FOREIGN KEY(org_id,assignee_id) REFERENCES boss.members(org_id,id), FOREIGN KEY(org_id,created_by) REFERENCES boss.members(org_id,id),
  CHECK(kind<>'milestone' OR (start_date=end_date AND progress IN(0,100))),
  CHECK(status<>'todo' OR progress=0), CHECK(status='cancelled' OR ((status='done')=(progress=100)))
);
CREATE TABLE boss.okr_task_dependencies (
  org_id uuid NOT NULL, project_id uuid NOT NULL, task_id uuid NOT NULL, predecessor_id uuid NOT NULL,
  PRIMARY KEY(org_id,task_id,predecessor_id), CHECK(task_id<>predecessor_id),
  FOREIGN KEY(org_id,project_id,task_id) REFERENCES boss.okr_tasks(org_id,project_id,id),
  FOREIGN KEY(org_id,project_id,predecessor_id) REFERENCES boss.okr_tasks(org_id,project_id,id)
);
CREATE TABLE boss.okr_work_links (
  org_id uuid NOT NULL, task_id uuid NOT NULL, work_task_id uuid NOT NULL, created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(org_id,work_task_id), FOREIGN KEY(org_id,task_id) REFERENCES boss.okr_tasks(org_id,id),
  FOREIGN KEY(org_id,work_task_id) REFERENCES boss.tasks(org_id,id) ON DELETE CASCADE,
  FOREIGN KEY(org_id,created_by) REFERENCES boss.members(org_id,id)
);
CREATE TABLE boss.okr_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES boss.orgs(id),
  target_type varchar(16) NOT NULL CHECK(target_type IN ('objective','kr','project','task')), target_id uuid NOT NULL, project_id uuid,
  action varchar(60) NOT NULL, summary varchar(2400) NOT NULL, detail jsonb NOT NULL DEFAULT '{}', actor_id uuid NOT NULL,
  work_task_id uuid, occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(org_id,project_id) REFERENCES boss.okr_projects(org_id,id), FOREIGN KEY(org_id,actor_id) REFERENCES boss.members(org_id,id),
  FOREIGN KEY(org_id,work_task_id) REFERENCES boss.tasks(org_id,id) ON DELETE SET NULL (work_task_id)
);
CREATE INDEX okr_objectives_period_idx ON boss.okr_objectives(org_id,period,department_id);
CREATE INDEX okr_key_results_objective_idx ON boss.okr_key_results(org_id,objective_id);
CREATE INDEX okr_projects_kr_idx ON boss.okr_projects(org_id,kr_id);
CREATE INDEX okr_members_member_idx ON boss.okr_project_members(org_id,member_id,project_id);
CREATE INDEX okr_tasks_project_idx ON boss.okr_tasks(org_id,project_id);
CREATE INDEX okr_work_links_task_idx ON boss.okr_work_links(org_id,task_id);
CREATE INDEX okr_updates_target_idx ON boss.okr_updates(org_id,target_type,target_id,occurred_at);
DO $$ DECLARE relation text; BEGIN
  FOREACH relation IN ARRAY ARRAY['okr_periods','okr_objectives','okr_key_results','okr_projects','okr_project_members','okr_tasks','okr_task_dependencies','okr_work_links','okr_updates'] LOOP
    EXECUTE format('ALTER TABLE boss.%I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE boss.%I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY %I ON boss.%I USING (org_id=nullif(current_setting(''boss.org_id'',true),'''')::uuid) WITH CHECK (org_id=nullif(current_setting(''boss.org_id'',true),'''')::uuid)',relation||'_isolation',relation);
    EXECUTE format('GRANT SELECT,INSERT ON boss.%I TO boss_runtime',relation);
  END LOOP;
END $$;
GRANT UPDATE(title,owner_id,aligned_kr_id,status,health,version) ON boss.okr_objectives TO boss_runtime;
GRANT UPDATE(title,owner_id,mode,unit,baseline,target,current,health,updated_date,version) ON boss.okr_key_results TO boss_runtime;
GRANT UPDATE(title,kr_id,department_id,owner_id,start_date,end_date,description,status,health,version) ON boss.okr_projects TO boss_runtime;
GRANT UPDATE(title,assignee_id,kind,start_date,end_date,deliverable,progress,status,note,version) ON boss.okr_tasks TO boss_runtime;
GRANT UPDATE(task_id,created_by,created_at) ON boss.okr_work_links TO boss_runtime;
GRANT DELETE ON boss.okr_project_members,boss.okr_task_dependencies,boss.okr_work_links TO boss_runtime;
