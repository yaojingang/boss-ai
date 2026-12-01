import { describe, expect, it } from 'vitest';
import { checkPasswordPolicy, DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from '../src/password.js';
import { digestToken, isTokenFormat, newToken, sameDigest } from '../src/tokens.js';

describe('passwords', () => {
  it('hashes with a random salt and verifies only the right password', async () => {
    const first = await hashPassword('correct horse battery');
    const second = await hashPassword('correct horse battery');
    expect(first).toMatch(/^\$scrypt\$ln=15,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
    expect(await verifyPassword('correct horse battery', first)).toBe(true);
    expect(await verifyPassword('correct horse batterz', first)).toBe(false);
  });

  it('rejects malformed hashes without throwing', async () => {
    expect(await verifyPassword('anything', 'plain')).toBe(false);
    expect(await verifyPassword('anything', '$scrypt$ln=99,r=8,p=1$a$b')).toBe(false);
    expect(await verifyPassword('anything', DUMMY_PASSWORD_HASH)).toBe(false);
  });

  it('enforces length limits', () => {
    expect(checkPasswordPolicy('short')).toBe('PASSWORD_TOO_SHORT');
    expect(checkPasswordPolicy('x'.repeat(129))).toBe('PASSWORD_TOO_LONG');
    expect(checkPasswordPolicy('long enough pass')).toBeNull();
  });
});

describe('tokens', () => {
  it('creates 256-bit url-safe tokens and stores only digests', () => {
    const token = newToken();
    expect(isTokenFormat(token)).toBe(true);
    expect(isTokenFormat(`${token}x`)).toBe(false);
    expect(isTokenFormat('a'.repeat(42) + '!')).toBe(false);
    expect(digestToken(token)).toHaveLength(32);
    expect(sameDigest(digestToken(token), digestToken(token))).toBe(true);
    expect(sameDigest(digestToken(token), digestToken(newToken()))).toBe(false);
    expect(sameDigest(digestToken(token), Buffer.alloc(3))).toBe(false);
  });
});
