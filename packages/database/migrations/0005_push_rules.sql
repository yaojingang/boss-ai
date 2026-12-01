-- 推送规则：对应“推送与总结”页的四条规则，每个组织一套，创建组织时写入默认值。
-- 推送渠道、发件箱与发送随 W5 接入；在此之前运行时只读，用于页面显示推送时间。
CREATE TABLE boss.push_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  kind varchar(32) NOT NULL,
  recipients varchar(32) NOT NULL,
  cadence varchar(16) NOT NULL,
  local_time time,
  weekday smallint,
  channel varchar(16) NOT NULL,
  enabled boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT push_rules_kind_unique UNIQUE (org_id, kind),
  CONSTRAINT push_rules_kind_valid CHECK (kind IN ('member_digest', 'team_digest', 'weekly_review', 'budget_alert')),
  CONSTRAINT push_rules_recipients_valid CHECK (recipients IN ('self', 'leads', 'boss', 'member_and_leads')),
  CONSTRAINT push_rules_cadence_valid CHECK (cadence IN ('daily', 'next_day', 'weekly', 'realtime')),
  CONSTRAINT push_rules_time_required CHECK ((cadence = 'realtime') = (local_time IS NULL)),
  CONSTRAINT push_rules_weekday_valid CHECK ((cadence = 'weekly') = (weekday IS NOT NULL) AND (weekday IS NULL OR weekday BETWEEN 1 AND 7)),
  CONSTRAINT push_rules_channel_valid CHECK (channel IN ('feishu_dm', 'feishu_group', 'email'))
);

ALTER TABLE boss.push_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.push_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY push_rules_isolation ON boss.push_rules
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);

-- 默认规则与原型一致：员工草稿 23:30、团队汇总次日 09:00、周度复盘周一 09:30（停用）、预算告警实时。
CREATE FUNCTION boss_meta.seed_push_rules() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
BEGIN
  INSERT INTO boss.push_rules (org_id, kind, recipients, cadence, local_time, weekday, channel, enabled) VALUES
    (NEW.id, 'member_digest', 'self', 'daily', '23:30', NULL, 'feishu_dm', true),
    (NEW.id, 'team_digest', 'leads', 'next_day', '09:00', NULL, 'feishu_group', true),
    (NEW.id, 'weekly_review', 'boss', 'weekly', '09:30', 1, 'email', false),
    (NEW.id, 'budget_alert', 'member_and_leads', 'realtime', NULL, NULL, 'feishu_dm', true)
  ON CONFLICT (org_id, kind) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION boss_meta.seed_push_rules() FROM PUBLIC;
CREATE TRIGGER orgs_seed_push_rules AFTER INSERT ON boss.orgs FOR EACH ROW EXECUTE FUNCTION boss_meta.seed_push_rules();

INSERT INTO boss.push_rules (org_id, kind, recipients, cadence, local_time, weekday, channel, enabled)
SELECT o.id, d.kind, d.recipients, d.cadence, d.local_time, d.weekday, d.channel, d.enabled
  FROM boss.orgs o
 CROSS JOIN (VALUES
   ('member_digest', 'self', 'daily', '23:30'::time, NULL::smallint, 'feishu_dm', true),
   ('team_digest', 'leads', 'next_day', '09:00'::time, NULL::smallint, 'feishu_group', true),
   ('weekly_review', 'boss', 'weekly', '09:30'::time, 1::smallint, 'email', false),
   ('budget_alert', 'member_and_leads', 'realtime', NULL::time, NULL::smallint, 'feishu_dm', true)
 ) AS d(kind, recipients, cadence, local_time, weekday, channel, enabled)
ON CONFLICT (org_id, kind) DO NOTHING;

GRANT SELECT ON boss.push_rules TO boss_runtime;
