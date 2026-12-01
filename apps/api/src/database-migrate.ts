import pg from 'pg';
import { applyMigrations, loadMigrations } from '../../../packages/database/src/migrations.js';

/** 受控迁移入口：使用库所有者连接串，只由 ops 命令调用，应用启动时不执行。 */
const url = process.env.BOSS_MIGRATION_DATABASE_URL;
if (!url) {
  process.stderr.write('BOSS_MIGRATION_DATABASE_URL is required\n');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const applied = await applyMigrations(pool, await loadMigrations());
  process.stdout.write(applied.length ? `Applied: ${applied.join(', ')}\n` : 'Schema already current\n');
} finally {
  await pool.end();
}
