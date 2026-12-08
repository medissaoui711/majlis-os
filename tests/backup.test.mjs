import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createReviewStore } from '../server/storage/review-store.mjs';
import { verifyBackupManifest } from '../server/security/backup-manifest.mjs';

let temporaryDirectory;
let store;
const previousDataDirectory = process.env.MAJLIS_DATA_DIR;

afterEach(() => {
  try { store?.close(); } catch { /* cleanup */ }
  store = undefined;
  if (previousDataDirectory === undefined) delete process.env.MAJLIS_DATA_DIR;
  else process.env.MAJLIS_DATA_DIR = previousDataDirectory;
  if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = undefined;
});

describe('verified SQLite backup destination policy', () => {
  it('verifies the backup bytes, manifest digest and exact backup filename', () => {
    temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'majlis-backup-manifest-'));
    const backupPath = path.join(temporaryDirectory, 'agency.sqlite');
    const bytes = Buffer.from('verified sqlite backup bytes');
    const digest = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(backupPath, bytes);
    writeFileSync(`${backupPath}.sha256`, `${digest}  agency.sqlite\ncreated_at=2026-12-09T00:00:00.000Z\n`);
    expect(verifyBackupManifest(backupPath)).toBe(digest);
    writeFileSync(backupPath, Buffer.from('tampered backup bytes'));
    expect(() => verifyBackupManifest(backupPath)).toThrow(/does not match its SHA-256 manifest/);
  });

  it('refuses backups inside the live database directory or on the same filesystem', async () => {
    temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), 'majlis-backup-test-'));
    const dataDirectory = path.join(temporaryDirectory, 'data');
    process.env.MAJLIS_DATA_DIR = dataDirectory;
    store = await createReviewStore();

    expect(() => store.backupTo(path.join(dataDirectory, 'backup.db'))).toThrow(/outside the live SQLite data directory/);
    const sameVolumeBackup = path.join(temporaryDirectory, 'backup.db');
    expect(() => store.backupTo(sameVolumeBackup)).toThrow(/separate filesystem\/volume/);
    expect(existsSync(sameVolumeBackup)).toBe(false);
  });
});
