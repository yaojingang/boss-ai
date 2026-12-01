import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PoolClient } from 'pg';
import * as schema from './schema.js';

export interface ConnectionPool {
  connect(): Promise<PoolClient>;
}

/** 必须来自服务端已验证的身份；本包不处理 HTTP 输入。 */
export interface OrgDatabaseContext {
  readonly orgId: string;
}

export interface OrgTransaction {
  readonly orgId: string;
  readonly db: NodePgDatabase<typeof schema>;
  readonly client: PoolClient;
}

export interface TransactionOptions {
  readonly isolationLevel: 'read committed' | 'repeatable read';
  readonly readOnly?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(value: string, field: string): void {
  if (!UUID.test(value)) throw new TypeError(`${field} must be a UUID`);
}

export async function withConnectionTransaction<T>(pool: ConnectionPool, operation: (client: PoolClient) => Promise<T>, options?: TransactionOptions): Promise<T> {
  const client = await pool.connect();
  let destroy = true;
  try {
    await client.query('BEGIN');
    destroy = false;
    try {
      if (options) {
        await client.query(`SET TRANSACTION ISOLATION LEVEL ${options.isolationLevel === 'repeatable read' ? 'REPEATABLE READ' : 'READ COMMITTED'}${options.readOnly ? ', READ ONLY' : ''}`);
      }
      const result = await operation(client);
      const committed = await client.query('COMMIT');
      if (committed.command !== 'COMMIT') throw new Error(`Transaction did not commit: PostgreSQL returned ${committed.command}`);
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        destroy = true;
        throw new AggregateError([error, rollbackError], 'Transaction failed and rollback could not complete');
      }
      throw error;
    }
  } finally {
    client.release(destroy);
  }
}

/** 组织隔离：在事务内设置 boss.org_id，RLS 据此过滤；动作与范围授权由调用方服务负责。 */
export async function withOrgTransaction<T>(pool: ConnectionPool, context: OrgDatabaseContext, operation: (transaction: OrgTransaction) => Promise<T>, options?: TransactionOptions): Promise<T> {
  assertUuid(context.orgId, 'orgId');
  return withConnectionTransaction(pool, async client => {
    await client.query("SELECT set_config('boss.org_id', $1, true)", [context.orgId]);
    return operation({ orgId: context.orgId, client, db: drizzle(client, { schema }) });
  }, options);
}
