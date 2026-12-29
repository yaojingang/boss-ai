import { describe, expect, it } from 'vitest';
import { isValidLlmBaseUrl } from '../../contracts/src/llm-settings.js';
import { decryptApiKey, encryptApiKey, maskApiKey } from '../src/llm-settings.js';

describe('llm-settings crypto & validation helpers', () => {
  it('encrypts and decrypts API keys with AES-256-GCM and rejects tampered ciphertext or wrong secret', () => {
    const secret = 'server-side-encryption-secret';
    const raw = 'sk-proj-abc1234567890xyz';
    const encoded = encryptApiKey(raw, secret);
    expect(encoded.startsWith('v1:')).toBe(true);
    expect(encoded).not.toContain(raw);
    expect(decryptApiKey(encoded, secret)).toBe(raw);
    expect(decryptApiKey(encoded, 'wrong-secret')).toBeNull();
    expect(decryptApiKey('v1:bad', secret)).toBeNull();
    expect(decryptApiKey('plain', secret)).toBeNull();
  });

  it('masks API keys safely for display', () => {
    expect(maskApiKey('sk-live-abcdef1234')).toBe('sk-••••1234');
    expect(maskApiKey('abcdef1234567890')).toBe('••••7890');
    expect(maskApiKey('short')).toBe('••••');
    expect(maskApiKey('')).toBe('');
  });

  it('validates HTTPS or loopback HTTP base URLs only', () => {
    expect(isValidLlmBaseUrl('https://api.deepseek.com/v1')).toBe(true);
    expect(isValidLlmBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isValidLlmBaseUrl('http://localhost:8000/v1')).toBe(true);
    expect(isValidLlmBaseUrl('http://api.example.com/v1')).toBe(false);
    expect(isValidLlmBaseUrl('not-a-url')).toBe(false);
  });
});
