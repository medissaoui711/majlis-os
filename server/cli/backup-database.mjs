import path from 'node:path';
import { stdout } from 'node:process';
import { createReviewStore } from '../storage/review-store.mjs';

async function main() {
  const destination = process.argv[2];
  if (!destination || process.argv.length !== 3) {
    throw new Error('Usage: npm run db:backup -- <destination-on-separate-volume>');
  }
  const store = await createReviewStore();
  try {
    const backup = store.backupTo(path.resolve(destination));
    stdout.write('Verified SQLite backup created.\n');
    stdout.write(`File: ${backup.path}\nSHA-256: ${backup.sha256}\nManifest: ${backup.manifestPath}\nCreated: ${backup.createdAt}\n`);
  } finally {
    store.close();
  }
}

main().catch((error) => {
  stdout.write(`Database backup failed: ${error.message}\n`);
  process.exitCode = 1;
});
