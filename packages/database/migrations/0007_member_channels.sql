-- 员工私聊：绑定校验过的成员邮箱和应用身份，发送时复核，避免身份变更后发给旧账号。
CREATE TABLE boss.member_channels (
  org_id uuid NOT NULL REFERENCES boss.orgs(id),
  member_id uuid NOT NULL,
  channel varchar(16) NOT NULL DEFAULT 'feishu_dm' CHECK (channel = 'feishu_dm'),
  app_id varchar(128) NOT NULL,
  email varchar(320),
  external_user_id varchar(128),
  verified_at timestamptz,
  checked_at timestamptz NOT NULL DEFAULT now(),
  last_error varchar(32),
  PRIMARY KEY (org_id, member_id, channel),
  FOREIGN KEY (org_id, member_id) REFERENCES boss.members(org_id, id),
  CHECK ((external_user_id IS NULL) = (verified_at IS NULL)),
  CHECK (external_user_id IS NULL OR (length(external_user_id) > 0 AND email IS NOT NULL))
);
CREATE UNIQUE INDEX member_channels_identity_unique ON boss.member_channels (org_id, app_id, external_user_id) WHERE external_user_id IS NOT NULL;
ALTER TABLE boss.member_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.member_channels FORCE ROW LEVEL SECURITY;
CREATE POLICY member_channels_isolation ON boss.member_channels
  USING (org_id = nullif(current_setting('boss.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('boss.org_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON boss.member_channels TO boss_runtime;

ALTER TABLE boss.push_outbox
  ADD COLUMN recipient_member_id uuid,
  ADD COLUMN recipient varchar(128),
  ADD COLUMN recipient_app_id varchar(128),
  ADD COLUMN external_message_id varchar(128),
  ADD CONSTRAINT push_outbox_recipient_fk FOREIGN KEY (org_id, recipient_member_id) REFERENCES boss.members(org_id, id),
  ADD CONSTRAINT push_outbox_dm_recipient_required CHECK (channel <> 'feishu_dm' OR (
    recipient_member_id IS NOT NULL AND recipient IS NOT NULL AND length(recipient) > 0 AND recipient_app_id IS NOT NULL
  ));
