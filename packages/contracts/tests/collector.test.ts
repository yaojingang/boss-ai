import { describe, expect, it } from 'vitest';
import { costMinor, SAMPLE_PRICE } from '../src/pricing.js';
import { pairSchema, redactSummary, sessionItemSchema, usageItemSchema } from '../src/collector.js';

describe('collector contracts', () => {
  it('accepts a well-formed pairing request and normalizes the code', () => {
    expect(pairSchema.parse({ code: 'k7f2-9qxd', name: 'Acme 管理员的 MacBook', platform: 'darwin' }).code).toBe('K7F2-9QXD');
    expect(pairSchema.safeParse({ code: 'K7F2', name: 'x', platform: 'darwin' }).success).toBe(false);
  });

  it('validates session items', () => {
    const session = { tool: 'codex', externalId: 'thread-1', project: 'boss-ai', turns: 3, startedAt: '2026-11-09T01:00:00Z', endedAt: '2026-11-09T02:00:00Z' };
    expect(sessionItemSchema.safeParse(session).success).toBe(true);
    expect(sessionItemSchema.safeParse({ ...session, tool: 'notepad' }).success).toBe(false);
    expect(sessionItemSchema.safeParse({ ...session, endedAt: '2026-11-09T00:00:00Z' }).success).toBe(false);
    expect(sessionItemSchema.safeParse({ ...session, transcript: '原文' }).success).toBe(false);
  });

  it('requires usage buckets to start on the hour with non-negative integer counts', () => {
    const usage = { tool: 'claude_code', sessionExternalId: 's-1', model: 'claude-opus', bucketStart: '2026-11-09T01:00:00Z', input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
    expect(usageItemSchema.safeParse(usage).success).toBe(true);
    expect(usageItemSchema.safeParse({ ...usage, bucketStart: '2026-11-09T01:30:00Z' }).success).toBe(false);
    expect(usageItemSchema.safeParse({ ...usage, bucketStart: '2026-11-09T09:00:00+08:00' }).success).toBe(true);
    expect(usageItemSchema.safeParse({ ...usage, input: -1 }).success).toBe(false);
    expect(usageItemSchema.safeParse({ ...usage, output: 1.5 }).success).toBe(false);
  });

  it('redacts secrets and truncates prompt summaries to 90 characters', () => {
    expect(redactSummary('使用 boss_'+('ab_-'.repeat(10))+'ab-')).toBe('使用 [已脱敏]');
    expect(redactSummary('请用 sk-abcdefghijklmnopqrstuv 调用接口')).toBe('请用 [已脱敏] 调用接口');
    expect(redactSummary('联系 13812345678 或 a.b@example.com')).toBe('联系 [已脱敏] 或 [已脱敏]');
    expect(redactSummary('  多余   空白\n换行  ')).toBe('多余 空白 换行');
    expect(redactSummary('长'.repeat(120))).toHaveLength(90);
    expect(redactSummary('')).toBeNull();
    expect(redactSummary('@"/Users/dev/Documents/Acme 策略.pptx" 按官网配色')).toBe('@Acme 策略.pptx 按官网配色');
    expect(redactSummary('看 /Users/dev/AI Coding/boss-ai/README.md 和 /home/me/a.txt')).toBe('看 README.md 和 a.txt');
  });

  it('keeps only file names for Windows paths when distributing the collector to members', () => {
    expect(redactSummary('看 @"C:\\Users\\me\\Work Projects\\Acme" 和 C:\\Users\\me\\secret.txt')).toBe('看 @Acme 和 secret.txt');
  });
});

describe('sample pricing', () => {
  it('prices each token type per million in fen and rounds once', () => {
    expect(SAMPLE_PRICE).toEqual({ input: 1500, output: 6000, cacheRead: 150, cacheWrite: 1800 });
    expect(costMinor({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 })).toBe(9450);
    expect(costMinor({ input: 0, output: 0, cacheRead: 1_200_000_000, cacheWrite: 0 })).toBe(180_000);
    expect(costMinor({ input: 333, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(0);
  });
});
