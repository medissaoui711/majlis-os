import initSqlJs from 'sql.js';
import { createCrmStore } from './crm-store.mjs';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_REVIEWS = 200;
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');


function isPathWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function writeAtomicFile(targetPath, bytes) {
  const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, targetPath);
    if (process.platform !== 'win32') {
      const directoryDescriptor = openSync(path.dirname(targetPath), 'r');
      try { fsyncSync(directoryDescriptor); } finally { closeSync(directoryDescriptor); }
    }
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporaryPath); } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') throw cleanupError;
    }
    throw error;
  }
}

function resolveDataDirectory() {
  if (process.env.MAJLIS_DATA_DIR?.trim()) return path.resolve(process.env.MAJLIS_DATA_DIR);

  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'MajlisOS');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'MajlisOS');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'majlis-os');
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function acquireProcessLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let descriptor;
    try {
      descriptor = openSync(lockPath, 'wx', 0o600);
      writeFileSync(descriptor, String(process.pid) + '\n');
      fsyncSync(descriptor);
      closeSync(descriptor);
      return;
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      if (error.code !== 'EEXIST') throw error;

      let ownerPid;
      try {
        ownerPid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
      } catch (readError) {
        if (readError.code !== 'ENOENT') throw readError;
      }
      if (isProcessAlive(ownerPid)) {
        throw new Error(`Majlis OS data directory is already in use by process ${ownerPid}.`);
      }
      try { unlinkSync(lockPath); } catch (unlinkError) {
        if (unlinkError.code !== 'ENOENT') throw unlinkError;
      }
    }
  }
  throw new Error('Could not acquire the Majlis OS data-directory lock.');
}

function releaseProcessLock(lockPath) {
  try {
    const ownerPid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
    if (ownerPid === process.pid) unlinkSync(lockPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function persistDatabase(database, databasePath, dataDirectory) {
  const temporaryPath = `${databasePath}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporaryPath, 'wx', 0o600);
    writeFileSync(descriptor, Buffer.from(database.export()));
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, databasePath);

    if (process.platform !== 'win32') {
      let directoryDescriptor;
      try {
        directoryDescriptor = openSync(dataDirectory, 'r');
        fsyncSync(directoryDescriptor);
      } finally {
        if (directoryDescriptor !== undefined) closeSync(directoryDescriptor);
      }
    }
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporaryPath); } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') throw cleanupError;
    }
    throw error;
  }
}

function queryOne(database, sql, parameters = []) {
  const statement = database.prepare(sql);
  try {
    if (parameters.length) statement.bind(parameters);
    return statement.step() ? statement.getAsObject() : null;
  } finally {
    statement.free();
  }
}

function queryAll(database, sql, parameters = []) {
  const statement = database.prepare(sql);
  try {
    if (parameters.length) statement.bind(parameters);
    const rows = [];
    while (statement.step()) rows.push(statement.getAsObject());
    return rows;
  } finally {
    statement.free();
  }
}

function runMigrations(database) {
  database.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

  let changed = false;
  const migrationsDirectory = path.join(moduleDirectory, 'migrations');
  const migrationFiles = readdirSync(migrationsDirectory)
    .filter((name) => /^\d{3,}-[a-z0-9-]+\.sql$/.test(name))
    .sort();

  for (const name of migrationFiles) {
    const version = Number(name.slice(0, name.indexOf('-')));
    const applied = queryOne(database, 'SELECT 1 FROM schema_migrations WHERE version = ?', [version]);
    if (applied) continue;

    const sql = readFileSync(path.join(migrationsDirectory, name), 'utf8');
    database.run('BEGIN IMMEDIATE');
    try {
      database.exec(sql);
      database.run(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        [version, name, new Date().toISOString()],
      );
      database.run('COMMIT');
      changed = true;
    } catch (error) {
      database.run('ROLLBACK');
      throw error;
    }
  }
  return changed;
}

function mapReview(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    scope: row.scope,
    council: row.council,
    stack: JSON.parse(row.stack_json),
    status: row.status,
    experts: JSON.parse(row.experts_json),
    createdAt: row.created_at,
  };
}

export async function createReviewStore() {
  const dataDirectory = resolveDataDirectory();
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });

  const databasePath = path.join(dataDirectory, 'majlis.sqlite3');
  const lockPath = path.join(dataDirectory, 'majlis.lock');
  acquireProcessLock(lockPath);

  let database;
  try {
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const databaseExists = existsSync(databasePath);
    database = databaseExists
      ? new SQL.Database(new Uint8Array(readFileSync(databasePath)))
      : new SQL.Database();
    database.run('PRAGMA foreign_keys = ON');
    database.run('PRAGMA synchronous = FULL');

    const migrated = runMigrations(database);
    if (!databaseExists || migrated) persistDatabase(database, databasePath, dataDirectory);

    const findByKey = 'SELECT reviews.* FROM idempotency_keys INNER JOIN reviews ON reviews.id = idempotency_keys.review_id WHERE idempotency_keys.key = ?';
    const insertReview = `
      INSERT INTO reviews (
        id, title, description, scope, council, stack_json, status, experts_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const insertIdempotencyKey = 'INSERT INTO idempotency_keys (key, review_id, created_at) VALUES (?, ?, ?)';
    function persistCurrentDatabase() {
      try {
        persistDatabase(database, databasePath, dataDirectory);
      } catch (error) {
        database.close();
        database = new SQL.Database(new Uint8Array(readFileSync(databasePath)));
        database.run('PRAGMA foreign_keys = ON');
        database.run('PRAGMA synchronous = FULL');
        throw error;
      }
    }

    const crmStore = createCrmStore(() => database, persistCurrentDatabase);
    const pruneReviews = `
      DELETE FROM reviews
      WHERE id IN (
        SELECT id FROM reviews
        ORDER BY created_at DESC, rowid DESC
        LIMIT -1 OFFSET ?
      )
    `;

    return Object.freeze({
      kind: 'sqlite-local',
      databasePath,
      crm: crmStore,
      backupTo(destinationPath) {
        const destination = path.resolve(destinationPath);
        const destinationDirectory = path.dirname(destination);
        mkdirSync(destinationDirectory, { recursive: true, mode: 0o700 });
        if (isPathWithin(dataDirectory, destination)) {
          throw new Error('Backup destination must be outside the live SQLite data directory.');
        }
        if (statSync(destinationDirectory).dev === statSync(dataDirectory).dev) {
          throw new Error('Backup destination must be on a separate filesystem/volume from the live SQLite database.');
        }
        const manifestPath = `${destination}.sha256`;
        if (existsSync(destination) || existsSync(manifestPath)) {
          throw new Error('Backup destination or checksum manifest already exists; refusing to overwrite.');
        }
        const bytes = Buffer.from(database.export());
        const backupDatabase = new SQL.Database(new Uint8Array(bytes));
        try {
          const integrity = backupDatabase.exec('PRAGMA integrity_check');
          if (integrity[0]?.values?.[0]?.[0] !== 'ok') throw new Error('Backup integrity_check failed.');
          if (backupDatabase.exec('PRAGMA foreign_key_check').length) throw new Error('Backup contains foreign-key violations.');
        } finally {
          backupDatabase.close();
        }
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const createdAt = new Date().toISOString();
        const manifest = `${sha256}  ${path.basename(destination)}\ncreated_at=${createdAt}\n`;
        try {
          writeAtomicFile(destination, bytes);
          writeAtomicFile(manifestPath, Buffer.from(manifest, 'utf8'));
        } catch (error) {
          for (const createdPath of [destination, manifestPath]) {
            try { unlinkSync(createdPath); } catch (cleanupError) {
              if (cleanupError.code !== 'ENOENT') throw cleanupError;
            }
          }
          throw error;
        }
        return { path: destination, sha256, manifestPath, createdAt };
      },
      listReviews() {
        return queryAll(database, 'SELECT * FROM reviews ORDER BY created_at DESC, rowid DESC').map(mapReview);
      },
      createReview(review, idempotencyKey) {
        database.run('BEGIN IMMEDIATE');
        let committed = false;
        try {
          const existing = queryOne(database, findByKey, [idempotencyKey]);
          if (existing) {
            database.run('COMMIT');
            committed = true;
            return { review: mapReview(existing), duplicate: true };
          }

          database.run(insertReview, [
            review.id,
            review.title,
            review.description,
            review.scope,
            review.council,
            JSON.stringify(review.stack),
            review.status,
            JSON.stringify(review.experts),
            review.createdAt,
          ]);
          database.run(insertIdempotencyKey, [idempotencyKey, review.id, review.createdAt]);
          database.run(pruneReviews, [MAX_REVIEWS]);
          database.run('COMMIT');
          committed = true;

          persistCurrentDatabase();
          return { review, duplicate: false };
        } catch (error) {
          if (!committed) database.run('ROLLBACK');
          throw error;
        }
      },
      close() {
        try {
          if (database) database.close();
        } finally {
          releaseProcessLock(lockPath);
        }
      },
    });
  } catch (error) {
    try { if (database) database.close(); } finally { releaseProcessLock(lockPath); }
    throw error;
  }
}
