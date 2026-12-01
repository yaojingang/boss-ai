import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checksumOf, MIGRATIONS_DIRECTORY } from '../src/migrations.js';
import { LATEST_SCHEMA_VERSION, MIGRATION_MANIFEST, validateMigrationHistory } from '../src/version.js';

describe('migration manifest', () => {
  it('lists every SQL file in order with its current checksum', async () => {
    const files = (await readdir(MIGRATIONS_DIRECTORY)).filter(name => name.endsWith('.sql')).sort();
    expect(MIGRATION_MANIFEST.map(entry => `${entry.id}.sql`)).toEqual(files);
    for (const entry of MIGRATION_MANIFEST) {
      expect(entry.checksum, entry.id).toBe(checksumOf(await readFile(join(MIGRATIONS_DIRECTORY, `${entry.id}.sql`), 'utf8')));
    }
    expect(LATEST_SCHEMA_VERSION).toBe(MIGRATION_MANIFEST.at(-1)?.id);
  });

  it('rejects malformed, duplicated or out-of-order history', () => {
    expect(() => validateMigrationHistory([{ id: '0001_a' }, { id: '0002_b' }])).not.toThrow();
    expect(() => validateMigrationHistory([{ id: '0002_b' }])).toThrow(/out of order/);
    expect(() => validateMigrationHistory([{ id: '0001_a' }, { id: '0001_b' }])).toThrow(/out of order/);
    expect(() => validateMigrationHistory([{ id: '1_a' }])).toThrow(/Invalid migration id/);
  });
});
