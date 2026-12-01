-- 推送发件箱与预算阈值。消息先落库再发送：同一去重键只发一次；结果未知时不自动重发。

CREATE TABLE boss.push_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  kind varchar(32) NOT NULL,
  dedupe_key varchar(200) NOT NULL,
  channel varchar(16) NOT NULL,
  title varchar(200) NOT NULL,
  payload jsonb NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error varchar(300),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT push_outbox_dedupe_unique UNIQUE (org_id, dedupe_key),
  CONSTRAINT push_outbox_creator_fk FOREIGN KEY (org_id, created_by) REFERENCES boss.members(org_id, id),
  CONSTRAINT push_outbox_kind_valid CHECK (kind IN ('member_digest', 'team_digest', 'weekly_review', 'budget_alert', 'test')),
  CONSTRAINT push_outbox_channel_valid CHECK (channel IN ('feishu_dm', 'feishu_group', 'email')),
  CONSTRAINT push_outbox_status_valid CHECK (status IN ('pending', 'sent', 'failed', 'unknown')),
  CONSTRAINT push_outbox_attempts_range CHECK (attempts BETWEEN 0 AND 5)
);
CREATE INDEX push_outbox_due_idx ON boss.push_outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX push_outbox_org_time_idx ON boss.push_outbox (org_id, created_at DESC);

-- 预算阈值：单人单日等价成本（分）。为空表示未设置，预算告警不触发。
CREATE TABLE boss.budget_policies (
  org_id uuid PRIMARY KEY REFERENCES boss.orgs(id),
  member_daily_cost_limit_minor bigint,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT budget_policies_limit_positive CHECK (member_daily_cost_limit_minor IS NULL OR member_daily_cost_limit_minor > 0),
  CONSTRAINT budget_policies_updater_fk FOREIGN KEY (org_id, updated_by) REFERENCES boss.members(org_id, id)
);

ALTER TABLE boss.push_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.push_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY push_outbox_isolation ON boss.push_outbox
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
ALTER TABLE boss.budget_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.budget_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY budget_policies_isolation ON boss.budget_policies
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

-- 首期只接飞书群机器人：预算告警与团队汇总一起发到群里。
UPDATE boss.push_rules SET channel = 'feishu_group', updated_at = now() WHERE kind = 'budget_alert';
CREATE OR REPLACE FUNCTION boss_meta.seed_push_rules() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  INSERT INTO boss.push_rules (org_id, kind, recipients, cadence, local_time, weekday, channel, enabled) VALUES
    (NEW.id, 'member_digest', 'self', 'daily', '23:30', NULL, 'feishu_dm', true),
    (NEW.id, 'team_digest', 'leads', 'next_day', '09:00', NULL, 'feishu_group', true),
    (NEW.id, 'weekly_review', 'boss', 'weekly', '09:30', 1, 'email', false),
    (NEW.id, 'budget_alert', 'member_and_leads', 'realtime', NULL, NULL, 'feishu_group', true)
  ON CONFLICT (org_id, kind) DO NOTHING;
  RETURN NEW;
END $$;

GRANT UPDATE (enabled, local_time, updated_at) ON boss.push_rules TO boss_runtime;
GRANT SELECT, INSERT, UPDATE ON boss.push_outbox, boss.budget_policies TO boss_runtime;
