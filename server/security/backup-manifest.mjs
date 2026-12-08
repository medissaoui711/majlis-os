import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function verifyBackupManifest(backupPath) {
  const resolved = path.resolve(backupPath);
  const backupStat = lstatSync(resolved);
  if (!backupStat.isFile() || backupStat.isSymbolicLink()) {
    throw new Error('Backup must be a regular, non-symlink file.');
  }
  const manifestPath = `${resolved}.sha256`;
  const manifestStat = lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    throw new Error('Backup SHA-256 manifest must be a regular, non-symlink file.');
  }
  const bytes = readFileSync(resolved);
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  const manifest = readFileSync(manifestPath, 'utf8');
  const firstLine = manifest.split(/\r?\n/, 1)[0];
  const match = /^([a-f0-9]{64})  ([^\r\n]+)$/.exec(firstLine);
  if (!match || match[1] !== actualHash || match[2] !== path.basename(resolved)) {
    throw new Error('Backup does not match its SHA-256 manifest.');
  }
  return actualHash;
}
