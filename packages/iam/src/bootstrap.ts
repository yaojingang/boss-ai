import { checkPasswordPolicy, hashPassword } from '../../authn/src/password.js';
import { withConnectionTransaction, type ConnectionPool } from '../../database/src/transactions.js';

export interface BootstrapInput {
  readonly orgName: string;
  readonly timezone?: string;
  readonly adminName: string;
  readonly adminEmail?: string;
  readonly password: string;
}

/**
 * 受控首管理员命令：只能用库所有者连接执行，且只能执行一次（当前部署只启用一个组织）。
 * 在同一事务内创建组织、首位成员、老板与系统管理员授权、登录账号和审计记录；未指定登录名时默认为 admin。
 */
export async function bootstrapOrganization(ownerPool: ConnectionPool, input: BootstrapInput): Promise<{ orgId: string; memberId: string }> {
  const problem = checkPasswordPolicy(input.password);
  if (problem) throw new Error(problem);
  const hash = await hashPassword(input.password);
  const email = (input.adminEmail ?? 'admin').trim().toLowerCase() || 'admin';
  return withConnectionTransaction(ownerPool, async client => {
    await client.query('LOCK TABLE boss.orgs IN EXCLUSIVE MODE');
    if ((await client.query('SELECT 1 FROM boss.orgs LIMIT 1')).rowCount) throw new Error('ALREADY_BOOTSTRAPPED');
    const orgId = (await client.query<{ id: string }>('INSERT INTO boss.orgs (name, timezone) VALUES ($1, $2) RETURNING id', [input.orgName.trim(), input.timezone ?? 'Asia/Shanghai'])).rows[0]!.id;
    const memberId = (await client.query<{ id: string }>("INSERT INTO boss.members (org_id, kind, name, email) VALUES ($1, 'human', $2, $3) RETURNING id", [orgId, input.adminName.trim(), email])).rows[0]!.id;
    await client.query("INSERT INTO boss.grants (org_id, member_id, role_code, scope_kind, created_by) VALUES ($1, $2, 'boss', 'org', $2), ($1, $2, 'system_admin', 'org', $2)", [orgId, memberId]);
    await client.query('INSERT INTO boss_auth.accounts (org_id, member_id, email, password_hash) VALUES ($1, $2, $3, $4)', [orgId, memberId, email, hash]);
    await client.query("INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, target_id) VALUES ($1, $2, 'org.bootstrapped', 'org', $1)", [orgId, memberId]);
    return { orgId, memberId };
  });
}
