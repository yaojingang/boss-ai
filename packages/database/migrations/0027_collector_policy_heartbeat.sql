-- 采集器保活心跳、远端设备采集策略（仅目录键/目录名与本地过滤规则，完整路径不入库）及采集器失联提醒规则。

ALTER TABLE boss.devices
  ADD COLUMN heartbeat_at timestamptz,
  ADD COLUMN collector_version varchar(32),
  ADD COLUMN sync_interval_minutes integer CHECK (sync_interval_minutes IS NULL OR sync_interval_minutes BETWEEN 1 AND 1440),
  ADD COLUMN policy_version integer NOT NULL DEFAULT 0 CHECK (policy_version >= 0),
  ADD COLUMN policy_synced_version integer NOT NULL DEFAULT 0 CHECK (policy_synced_version >= 0),
  ADD COLUMN policy_json jsonb NOT NULL DEFAULT '{"mode":"selected","enabledProjectKeys":[],"excludeKeywords":[],"mixedProjectRules":[],"globalIncludeKeywords":[]}'::jsonb,
  ADD COLUMN discovered_projects_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN policy_updated_at timestamptz;

ALTER TABLE boss.push_rules DROP CONSTRAINT push_rules_kind_valid;
ALTER TABLE boss.push_rules ADD CONSTRAINT push_rules_kind_valid
  CHECK (kind IN ('member_digest', 'team_digest', 'weekly_review', 'budget_alert', 'collector_offline'));

ALTER TABLE boss.push_outbox DROP CONSTRAINT push_outbox_kind_valid;
ALTER TABLE boss.push_outbox ADD CONSTRAINT push_outbox_kind_valid
  CHECK (kind IN ('member_digest', 'team_digest', 'weekly_review', 'budget_alert', 'collector_offline', 'test'));

CREATE OR REPLACE FUNCTION boss_meta.seed_push_rules() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  INSERT INTO boss.push_rules (org_id, kind, recipients, cadence, local_time, weekday, channel, enabled) VALUES
    (NEW.id, 'member_digest', 'self', 'daily', '23:30', NULL, 'feishu_dm', true),
    (NEW.id, 'team_digest', 'leads', 'next_day', '09:00', NULL, 'feishu_group', true),
    (NEW.id, 'weekly_review', 'boss', 'weekly', '09:30', 1, 'email', false),
    (NEW.id, 'budget_alert', 'member_and_leads', 'realtime', NULL, NULL, 'feishu_group', true),
    (NEW.id, 'collector_offline', 'self', 'daily', '10:00', NULL, 'feishu_dm', false)
  ON CONFLICT (org_id, kind) DO NOTHING;
  RETURN NEW;
END $$;

INSERT INTO boss.push_rules (org_id, kind, recipients, cadence, local_time, weekday, channel, enabled)
SELECT o.id, 'collector_offline', 'self', 'daily', '10:00'::time, NULL::smallint, 'feishu_dm', false
  FROM boss.orgs o
ON CONFLICT (org_id, kind) DO NOTHING;
