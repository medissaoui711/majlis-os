import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createReviewStore } from '../server/storage/review-store.mjs';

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
