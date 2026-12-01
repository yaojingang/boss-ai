import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withConnectionTransaction, type ConnectionPool } from './transactions.js';
import { MIGRATION_MANIFEST, validateMigrationHistory, type MigrationManifestEntry } from './version.js';

export interface DatabaseMigration {
  readonly id: string;
  readonly sql: string;
}

export const checksumOf = (sql: string): string => createHash('sha256').update(sql).digest('hex');

export const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../migrations/', import.meta.url));

/** 仅供受控迁移命令调用；应用启动时不得调用。 */
export async function loadMigrations(directory = MIGRATIONS_DIRECTORY, manifest: readonly MigrationManifestEntry[] = MIGRATION_MANIFEST): Promise<DatabaseMigration[]> {
  return Promise.all(manifest.map(async entry => ({ id: entry.id, sql: await readFile(join(directory, `${entry.id}.sql`), 'utf8') })));
}

/** 已执行的历史必须是计划历史的前缀且校验和一致；重复执行同一历史不产生变化。返回本次执行的迁移编号。 */
export async function applyMigrations(pool: ConnectionPool, migrations: readonly DatabaseMigration[]): Promise<string[]> {
  validateMigrationHistory(migrations);
  const planned = migrations.map(migration => ({ ...migration, checksum: checksumOf(migration.sql) }));
  return withConnectionTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(4120, 1)');
    await client.query('CREATE SCHEMA IF NOT EXISTS boss_meta');
    await client.query('REVOKE ALL ON SCHEMA boss_meta FROM PUBLIC');
    await client.query(`CREATE TABLE IF NOT EXISTS boss_meta.schema_migrations (
      id text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ id: string; checksum: string }>('SELECT id, checksum FROM boss_meta.schema_migrations ORDER BY id');
    rows.forEach((applied, index) => {
      const expected = planned[index];
      if (!expected || expected.id !== applied.id) throw new Error('Applied migration history is not a prefix of the planned history');
      if (expected.checksum !== applied.checksum) throw new Error(`Applied migration ${applied.id} has a different checksum`);
    });
    const pending = planned.slice(rows.length);
    for (const migration of pending) {
      await client.query(migration.sql);
      await client.query('INSERT INTO boss_meta.schema_migrations (id, checksum) VALUES ($1, $2)', [migration.id, migration.checksum]);
    }
    return pending.map(migration => migration.id);
  });
}

/** 运行时就绪检查：已执行历史须与编译期清单完全一致。 */
export async function schemaIsCurrent(pool: ConnectionPool, manifest: readonly MigrationManifestEntry[] = MIGRATION_MANIFEST): Promise<boolean> {
  return withConnectionTransaction(pool, async client => {
    const { rows } = await client.query<{ id: string; checksum: string }>('SELECT id, checksum FROM boss_meta.applied_migrations()');
    return rows.length === manifest.length && rows.every((row, index) => row.id === manifest[index]?.id && row.checksum === manifest[index]?.checksum);
  }, { isolationLevel: 'read committed', readOnly: true });
}
