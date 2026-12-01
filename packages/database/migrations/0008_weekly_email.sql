-- 周报邮箱按成员邮箱字段长度保存；每名老板独立投递，接收身份随发件箱保留。
ALTER TABLE boss.push_outbox
  ALTER COLUMN recipient TYPE varchar(320),
  ADD CONSTRAINT push_outbox_email_recipient_required CHECK (
    channel <> 'email' OR (kind = 'weekly_review' AND recipient_member_id IS NOT NULL AND recipient IS NOT NULL AND length(recipient) > 0)
  );
