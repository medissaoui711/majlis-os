import { describe, expect, it } from 'vitest';
import { hashOpaqueToken, hashPassword, isValidEmail, normalizeEmail, verifyPassword } from '../server/security/auth.mjs';

describe('local authentication primitives', () => {
  it('normalizes email consistently without changing stored display values', () => {
    expect(normalizeEmail('  User@Example.TEST  ')).toBe('user@example.test');
    expect(normalizeEmail('ＡＤＭＩＮ@example.test')).toBe('admin@example.test');
  });

  it('validates owner email input with a single RFC-style address shape', () => {
    expect(isValidEmail('owner@example.test')).toBe(true);
    expect(isValidEmail('  owner@example.test  ')).toBe(false);
    expect(isValidEmail('owner name@example.test')).toBe(false);
    expect(isValidEmail('owner@example')).toBe(false);
    expect(isValidEmail('x'.repeat(250) + '@example.test')).toBe(false);
  });

  it('hashes passwords with a salted scrypt record and verifies only the matching password', async () => {
    const encoded = await hashPassword('correct horse battery staple');
    expect(encoded.startsWith('scrypt$131072$8$1$')).toBe(true);
    expect(await verifyPassword('correct horse battery staple', encoded)).toBe(true);
    expect(await verifyPassword('incorrect horse battery staple', encoded)).toBe(false);
  });

  it('stores opaque tokens only as one-way SHA-256 hashes', () => {
    const token = 'random-high-entropy-token';
    expect(hashOpaqueToken(token)).toHaveLength(64);
    expect(hashOpaqueToken(token)).toBe(hashOpaqueToken(token));
    expect(hashOpaqueToken(token)).not.toBe(token);
  });

  it('rejects weak passwords before hashing', async () => {
    await expect(hashPassword('short')).rejects.toThrow('Password must contain 12 to 128 characters.');
  });
});
