import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const LOG_N = 15;
const OPTIONS: ScryptOptions = { N: 2 ** LOG_N, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const PREFIX = `$scrypt$ln=${LOG_N},r=8,p=1$`;
const KEY_LENGTH = 32;

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password.normalize('NFKC'), salt, KEY_LENGTH, OPTIONS, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${PREFIX}${salt.toString('base64url')}$${(await scrypt(password, salt)).toString('base64url')}`;
}

/** 账号不存在时用同等开销的摘要比对，避免通过耗时判断账号是否存在。 */
export const DUMMY_PASSWORD_HASH = `${PREFIX}${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(KEY_LENGTH).toString('base64url')}`;

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!stored.startsWith(PREFIX)) return false;
  const [salt, hash] = stored.slice(PREFIX.length).split('$');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  if (expected.length !== KEY_LENGTH) return false;
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'));
  return timingSafeEqual(actual, expected) && stored !== DUMMY_PASSWORD_HASH;
}

export type PasswordProblem = 'PASSWORD_TOO_SHORT' | 'PASSWORD_TOO_LONG';

export function checkPasswordPolicy(password: string): PasswordProblem | null {
  if (password.length < 10) return 'PASSWORD_TOO_SHORT';
  if (password.length > 128) return 'PASSWORD_TOO_LONG';
  return null;
}
