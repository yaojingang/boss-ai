import { parseArgs } from 'node:util';
import pg from 'pg';
import { bootstrapOrganization } from '../../../packages/iam/src/bootstrap.js';

/**
 * 受控首管理员入口：npm run ops -- auth:bootstrap --org <组织> --name <姓名> [--email admin]
 * 密码只从环境变量 BOSS_BOOTSTRAP_PASSWORD 读取，不经命令行参数，避免进入 shell 历史。
 */
const { values } = parseArgs({ options: { org: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' }, timezone: { type: 'string' } } });
const url = process.env.BOSS_MIGRATION_DATABASE_URL;
const password = process.env.BOSS_BOOTSTRAP_PASSWORD;
if (!url || !password || !values.org || !values.name) {
  process.stderr.write('Usage: BOSS_BOOTSTRAP_PASSWORD=... auth-bootstrap --org <组织> --name <姓名> [--email admin] [--timezone Asia/Shanghai]\n');
  process.exit(1);
}
const adminEmail = (values.email ?? 'admin').trim() || 'admin';
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const result = await bootstrapOrganization(pool, {
    orgName: values.org, adminName: values.name, adminEmail, password, ...(values.timezone ? { timezone: values.timezone } : {}),
  });
  process.stdout.write(`Organization ${result.orgId} created with first administrator ${result.memberId}\n`);
} catch (error) {
  process.stderr.write(`Bootstrap failed: ${(error as Error).message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
