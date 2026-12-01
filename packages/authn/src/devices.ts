import { randomInt } from 'node:crypto';
import { PAIRING_ALPHABET } from '../../contracts/src/collector.js';
import { withConnectionTransaction, type ConnectionPool } from '../../database/src/transactions.js';
import { digestToken, isTokenFormat, newToken } from './tokens.js';

export const PAIRING_TTL_MS = 10 * 60_000;

function newPairingCode(): string {
  const pick = () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
  return `${Array.from({ length: 4 }, pick).join('')}-${Array.from({ length: 4 }, pick).join('')}`;
}

/** 设备凭据：配对码与设备令牌只存摘要，只经 boss_auth_runtime 连接池访问。 */
export class DeviceCredentials {
  constructor(private readonly pool: ConnectionPool, private readonly now: () => Date = () => new Date()) {}

  async createPairingCode(orgId: string, memberId: string): Promise<{ code: string; expiresAt: Date }> {
    const code = newPairingCode();
    const expiresAt = new Date(this.now().getTime() + PAIRING_TTL_MS);
    await withConnectionTransaction(this.pool, client =>
      client.query('INSERT INTO boss_auth.pairing_codes (code_digest, org_id, member_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)',
        [digestToken(code), orgId, memberId, this.now(), expiresAt]));
    return { code, expiresAt };
  }

  /** 一次性使用：过期或已用的配对码返回 null。 */
  async claimPairingCode(code: string): Promise<{ orgId: string; memberId: string } | null> {
    return withConnectionTransaction(this.pool, async client => {
      const { rows } = await client.query<{ org_id: string; member_id: string }>(
        'UPDATE boss_auth.pairing_codes SET used_at = $2 WHERE code_digest = $1 AND used_at IS NULL AND expires_at > $2 RETURNING org_id, member_id',
        [digestToken(code.toUpperCase()), this.now()],
      );
      return rows[0] ? { orgId: rows[0].org_id, memberId: rows[0].member_id } : null;
    });
  }

  async issueToken(orgId: string, deviceId: string): Promise<string> {
    const token = newToken();
    await withConnectionTransaction(this.pool, client =>
      client.query('INSERT INTO boss_auth.device_tokens (org_id, device_id, token_digest, created_at) VALUES ($1, $2, $3, $4)', [orgId, deviceId, digestToken(token), this.now()]));
    return token;
  }

  async authenticate(token: unknown): Promise<{ orgId: string; deviceId: string } | null> {
    if (!isTokenFormat(token)) return null;
    return withConnectionTransaction(this.pool, async client => {
      const { rows } = await client.query<{ org_id: string; device_id: string }>(
        'SELECT org_id, device_id FROM boss_auth.device_tokens WHERE token_digest = $1 AND revoked_at IS NULL', [digestToken(token)]);
      return rows[0] ? { orgId: rows[0].org_id, deviceId: rows[0].device_id } : null;
    });
  }

  async revoke(orgId: string, deviceId: string): Promise<void> {
    await withConnectionTransaction(this.pool, client =>
      client.query('UPDATE boss_auth.device_tokens SET revoked_at = $3 WHERE org_id = $1 AND device_id = $2 AND revoked_at IS NULL', [orgId, deviceId, this.now()]));
  }
}
