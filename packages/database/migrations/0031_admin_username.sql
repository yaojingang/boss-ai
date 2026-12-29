-- 将已有组织的首位在职系统管理员登录用户名统一改为 admin（不再要求邮箱）；若 admin 已被占用或尚无管理员则幂等跳过。
DO $$
DECLARE
  target_account_id uuid;
  target_member_id uuid;
  target_org_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM boss_auth.accounts WHERE lower(email) = 'admin') THEN
    SELECT a.id, a.member_id, a.org_id INTO target_account_id, target_member_id, target_org_id
      FROM boss_auth.accounts a
     WHERE lower(a.email) = 'admin'
     LIMIT 1;
    IF target_member_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM boss.members m2
       WHERE m2.org_id = target_org_id AND lower(m2.email) = 'admin' AND m2.id <> target_member_id
    ) THEN
      UPDATE boss.members SET email = 'admin' WHERE id = target_member_id AND lower(coalesce(email, '')) <> 'admin';
    END IF;
    RETURN;
  END IF;

  SELECT a.id, a.member_id, a.org_id INTO target_account_id, target_member_id, target_org_id
    FROM boss_auth.accounts a
    JOIN boss.members m ON m.org_id = a.org_id AND m.id = a.member_id
    JOIN boss.grants g ON g.org_id = m.org_id AND g.member_id = m.id
   WHERE m.status = 'active'
     AND a.status = 'active'
     AND g.role_code = 'system_admin'
     AND g.revoked_at IS NULL
     AND (g.valid_until IS NULL OR g.valid_until > now())
   ORDER BY m.created_at ASC, a.created_at ASC
   LIMIT 1;

  IF target_account_id IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM boss.members m2
     WHERE m2.org_id = target_org_id AND lower(m2.email) = 'admin' AND m2.id <> target_member_id
  ) THEN
    RETURN;
  END IF;

  UPDATE boss_auth.accounts SET email = 'admin' WHERE id = target_account_id;
  UPDATE boss.members SET email = 'admin' WHERE id = target_member_id;
END $$;
