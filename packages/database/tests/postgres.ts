import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { applyMigrations, loadMigrations } from '../src/migrations.js';

export interface TestDatabase {
  readonly container: StartedPostgreSqlContainer;
  /** 库所有者：只用于迁移与测试夹具。 */
  readonly owner: pg.Pool;
  /** 业务运行时账号（boss_runtime）。 */
  readonly runtime: pg.Pool;
  /** 凭据运行时账号（boss_auth_runtime）。 */
  readonly auth: pg.Pool;
  close(): Promise<void>;
}

async function loginRole(owner: pg.Pool, container: StartedPostgreSqlContainer, name: string, role: string): Promise<pg.Pool> {
  const password = randomBytes(18).toString('base64url');
  await owner.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}' IN ROLE ${role}`);
  const url = new URL(container.getConnectionUri());
  url.username = name;
  url.password = password;
  return new pg.Pool({ connectionString: url.toString(), max: 4 });
}

/** 真实 PostgreSQL 18：所有者执行迁移；业务与凭据各用一个受限登录账号，用于验证 RLS 与权限分离。 */
export async function startTestDatabase(): Promise<TestDatabase> {
  const container = await new PostgreSqlContainer('postgres:18-alpine').start();
  const owner = new pg.Pool({ connectionString: container.getConnectionUri(), max: 4 });
  await applyMigrations(owner, await loadMigrations());
  const runtime = await loginRole(owner, container, 'boss_api', 'boss_runtime');
  const auth = await loginRole(owner, container, 'boss_auth_api', 'boss_auth_runtime');
  return {
    container, owner, runtime, auth,
    async close() {
      await Promise.all([runtime.end(), auth.end()]);
      await owner.end();
      await container.stop();
    },
  };
}
