-- 密钥变更与审计在凭据池的同一个事务内提交。
-- 凭据角色只能追加审计指定列，仍不能读取任何业务表。
GRANT USAGE ON SCHEMA boss TO boss_auth_runtime;
GRANT INSERT (org_id, actor_member_id, action, target_kind, target_id, detail)
  ON boss.audit_events TO boss_auth_runtime;
