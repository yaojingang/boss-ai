import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const FORMAT = /^[A-Za-z0-9_-]{43}$/;

/** 256 位随机令牌，base64url 编码 43 字符；数据库只存 SHA-256 摘要。 */
export const newToken = (): string => randomBytes(32).toString('base64url');
export const isTokenFormat = (value: unknown): value is string => typeof value === 'string' && FORMAT.test(value);
export const digestToken = (token: string): Buffer => createHash('sha256').update(token, 'ascii').digest();
export const sameDigest = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);
