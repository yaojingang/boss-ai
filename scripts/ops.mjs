import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = fileURLToPath(new URL('../', import.meta.url));
const devDir = join(root, '.local', 'dev');
const envFile = join(devDir, 'env');
const compose = ['compose', '-f', join(root, 'deploy', 'compose.development.yml')];
const PG_PORT = process.env.BOSS_POSTGRES_PORT ?? '55542';
const REDIS_PORT = process.env.BOSS_REDIS_PORT ?? '56479';

const secret = () => randomBytes(24).toString('base64url');

function readEnv() {
  if (process.env.NODE_ENV === 'production') return { ...process.env };
  return Object.fromEntries(readFileSync(envFile, 'utf8').split('\n').filter(line => line.includes('=')).map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

/** 生成本机开发口令：只写入 .local/dev（权限 0600，已被 Git 忽略）。已有的值保留，缺少的项补齐。 */
function init() {
  mkdirSync(devDir, { recursive: true, mode: 0o700 });
  const current = existsSync(envFile) ? readEnv() : {};
  if (!existsSync(join(devDir, 'postgres-password'))) writeFileSync(join(devDir, 'postgres-password'), secret(), { mode: 0o600 });
  const owner = readFileSync(join(devDir, 'postgres-password'), 'utf8').trim();
  const api = current.BOSS_RUNTIME_DB_PASSWORD ?? secret();
  const authApi = current.BOSS_AUTH_DB_PASSWORD ?? secret();
  const wanted = {
    BOSS_MIGRATION_DATABASE_URL: `postgres://boss_migration_owner:${owner}@127.0.0.1:${PG_PORT}/boss`,
    BOSS_RUNTIME_DB_PASSWORD: api,
    BOSS_DATABASE_URL: `postgres://boss_api:${api}@127.0.0.1:${PG_PORT}/boss`,
    BOSS_AUTH_DB_PASSWORD: authApi,
    BOSS_AUTH_DATABASE_URL: `postgres://boss_auth_api:${authApi}@127.0.0.1:${PG_PORT}/boss`,
    BOSS_REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}`,
    // 本机通过 http://127.0.0.1 访问，关闭 Secure Cookie；生产必须保持默认（开启）。
    BOSS_COOKIE_SECURE: 'false',
  };
  const merged = { ...wanted, ...current };
  if (Object.keys(wanted).every(key => key in current)) return;
  writeFileSync(envFile, `${Object.entries(merged).map(([key, value]) => `${key}=${value}`).join('\n')}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  process.stdout.write('Updated .local/dev/env\n');
}

function migrate() {
  const entry = process.env.NODE_ENV === 'production' ? [join(root, 'dist/apps/api/src/database-migrate.js')] : ['--import', 'tsx', join(root, 'apps/api/src/database-migrate.ts')];
  execFileSync(process.execPath, entry, { stdio: 'inherit', env: { ...process.env, ...readEnv() } });
}

/** 运行时登录账号只加入对应的权限角色，不是表所有者，不能绕过 RLS：业务用 boss_api，凭据用 boss_auth_api。 */
async function provisionRuntime() {
  const env = readEnv();
  const pool = new pg.Pool({ connectionString: env.BOSS_MIGRATION_DATABASE_URL, max: 1 });
  try {
    for (const [login, role, secretValue] of [['boss_api', 'boss_runtime', env.BOSS_RUNTIME_DB_PASSWORD], ['boss_auth_api', 'boss_auth_runtime', env.BOSS_AUTH_DB_PASSWORD]]) {
      const { rows } = await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [login]);
      const password = secretValue.replaceAll("'", "''");
      await pool.query(rows.length
        ? `ALTER ROLE ${login} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`
        : `CREATE ROLE ${login} LOGIN PASSWORD '${password}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION IN ROLE ${role}`);
      await pool.query(`GRANT ${role} TO ${login}`);
      const memberships = (await pool.query("SELECT r.rolname FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = $1", [login])).rows;
      if (memberships.length !== 1 || memberships[0].rolname !== role) throw new Error('Unsafe runtime role memberships');
    }
  } finally {
    await pool.end();
  }
}

/** 本机首管理员：密码随机生成并写入 .local/dev/admin-password（0600），不打印到终端。 */
function bootstrapAdmin(args) {
  if (process.env.NODE_ENV === 'production') {
    if (!process.env.BOSS_BOOTSTRAP_PASSWORD) throw new Error('BOSS_BOOTSTRAP_PASSWORD is required');
    execFileSync(process.execPath, [join(root, 'dist/apps/api/src/auth-bootstrap.js'), ...args], { stdio: 'inherit', env: process.env });
    return;
  }
  const file = join(devDir, 'admin-password');
  if (!existsSync(file)) writeFileSync(file, secret(), { mode: 0o600 });
  execFileSync(process.execPath, ['--import', 'tsx', join(root, 'apps/api/src/auth-bootstrap.ts'), ...args], {
    stdio: 'inherit', env: { ...process.env, ...readEnv(), BOSS_BOOTSTRAP_PASSWORD: readFileSync(file, 'utf8').trim() },
  });
  process.stdout.write('First administrator password is in .local/dev/admin-password\n');
}

/** 紧急找回管理后台访问路径：兼容非超级用户迁移账号与 FORCE RLS，重置为 '/' 或指定合法路径。 */
async function resetAdminPath(args) {
  if (args.length > 0 && !String(args[0] ?? '').trim()) throw new Error('Invalid admin path');
  const raw = args.length > 0 ? String(args[0]).trim() : '/';
  const target = raw === '/' ? '/' : raw.replace(/\/+$/, '');
  const reserved = new Set(['api', 'v1', 'hooks', 'assets', 'downloads', 'help', 'healthz', 'readyz']);
  const valid = target === '/' || (/^\/([a-z0-9][a-z0-9_-]{0,31})(\/[a-z0-9][a-z0-9_-]{0,31}){0,2}$/.test(target) && !reserved.has(target.split('/')[1]));
  if (!valid) throw new Error('Invalid admin path');
  const env = readEnv();
  const pool = new pg.Pool({ connectionString: env.BOSS_MIGRATION_DATABASE_URL, max: 1 });
  try {
    const orgs = (await pool.query('SELECT id FROM boss_meta.org_schedules()')).rows;
    for (const org of orgs) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('boss.org_id', $1, true)", [org.id]);
        await client.query(
          'INSERT INTO boss.site_settings (org_id, admin_path, updated_by, updated_at) VALUES ($1, $2, NULL, now()) ON CONFLICT (org_id) DO UPDATE SET admin_path = EXCLUDED.admin_path, updated_by = NULL, updated_at = now()',
          [org.id, target],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    process.stdout.write(`Admin path reset to ${target} (${orgs.length} orgs)\n`);
  } finally {
    await pool.end();
  }
}

/** 全量容器发版切流后将数据库中激活态热更标记归档，保持与 web-live/current.json 复位为 builtin 一致。 */
async function clearActiveWebRelease() {
  const env = readEnv();
  const pool = new pg.Pool({ connectionString: env.BOSS_MIGRATION_DATABASE_URL, max: 1 });
  try {
    const orgs = (await pool.query('SELECT id FROM boss_meta.org_schedules()')).rows;
    let cleared = 0;
    for (const org of orgs) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('boss.org_id', $1, true)", [org.id]);
        const updated = await client.query("UPDATE boss.web_releases SET active = false, status = 'archived' WHERE active = true RETURNING id, release_no");
        if (updated.rowCount && updated.rowCount > 0) {
          cleared += updated.rowCount;
          await client.query(
            "INSERT INTO boss.audit_events (org_id, actor_member_id, action, target_kind, detail) VALUES ($1, NULL, 'web_release.reset_by_fullstack', 'web_release', $2)",
            [org.id, JSON.stringify({ clearedReleaseNos: updated.rows.map(r => r.release_no) })],
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    process.stdout.write(`Cleared active web-live releases (${cleared})\n`);
  } finally {
    await pool.end();
  }
}

const commands = {
  'dev:init': init,
  async 'dev:up'() {
    init();
    execFileSync('docker', [...compose, 'up', '-d', '--wait'], { stdio: 'inherit' });
    migrate();
    await provisionRuntime();
    process.stdout.write('Development database and Redis are ready. Start the API with `npm run dev`.\n');
  },
  'dev:stop'() {
    execFileSync('docker', [...compose, 'stop'], { stdio: 'inherit' });
  },
  'db:migrate': migrate,
  'runtime:provision': provisionRuntime,
  'auth:bootstrap': () => bootstrapAdmin(process.argv.slice(3)),
  'site:reset-admin-path': () => resetAdminPath(process.argv.slice(3)),
  'web:clear-active': () => clearActiveWebRelease(),
};

const name = process.argv[2];
const command = commands[name];
if (!command) {
  process.stderr.write(`Usage: npm run ops -- <${Object.keys(commands).join('|')}>\n`);
  process.exitCode = 1;
} else {
  await command();
}
