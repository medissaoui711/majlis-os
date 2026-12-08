import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_REVIEWS = 200;
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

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

function runMigrations(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);

  const migrationsDirectory = path.join(moduleDirectory, 'migrations');
  const migrationFiles = readdirSync(migrationsDirectory)
    .filter((name) => /^\d{3,}-[a-z0-9-]+\.sql$/.test(name))
    .sort();

  for (const name of migrationFiles) {
    const version = Number(name.slice(0, name.indexOf('-')));
    const applied = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version);
    if (applied) continue;

    const sql = readFileSync(path.join(migrationsDirectory, name), 'utf8');
    database.transaction(() => {
      database.exec(sql);
      database.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(version, name, new Date().toISOString());
    }).immediate();
  }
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

export function createReviewStore() {
  const dataDirectory = resolveDataDirectory();
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });

  const databasePath = path.join(dataDirectory, 'majlis.sqlite3');
  const database = new Database(databasePath, { timeout: 5000 });
  database.pragma('foreign_keys = ON');
  database.pragma('busy_timeout = 5000');
  database.pragma('journal_mode = WAL');
  database.pragma('synchronous = FULL');
  runMigrations(database);

  const findByKey = database.prepare(`
    SELECT reviews.*
    FROM idempotency_keys
    INNER JOIN reviews ON reviews.id = idempotency_keys.review_id
    WHERE idempotency_keys.key = ?
  `);
  const insertReview = database.prepare(`
    INSERT INTO reviews (
      id, title, description, scope, council, stack_json, status, experts_json, created_at
    ) VALUES (
      @id, @title, @description, @scope, @council, @stack_json, @status, @experts_json, @created_at
    )
  `);
  const insertIdempotencyKey = database.prepare(
    'INSERT INTO idempotency_keys (key, review_id, created_at) VALUES (?, ?, ?)',
  );
  const pruneReviews = database.prepare(`
    DELETE FROM reviews
    WHERE id IN (
      SELECT id FROM reviews
      ORDER BY created_at DESC, rowid DESC
      LIMIT -1 OFFSET ?
    )
  `);
  const list = database.prepare(
    'SELECT * FROM reviews ORDER BY created_at DESC, rowid DESC',
  );

  const save = database.transaction((review, key) => {
    const existing = findByKey.get(key);
    if (existing) return { review: mapReview(existing), duplicate: true };

    insertReview.run({
      ...review,
      stack_json: JSON.stringify(review.stack),
      experts_json: JSON.stringify(review.experts),
      created_at: review.createdAt,
    });
    insertIdempotencyKey.run(key, review.id, review.createdAt);
    pruneReviews.run(MAX_REVIEWS);
    return { review, duplicate: false };
  }).immediate();

  return Object.freeze({
    kind: 'sqlite-local',
    databasePath,
    listReviews() {
      return list.all().map(mapReview);
    },
    createReview(review, idempotencyKey) {
      return save(review, idempotencyKey);
    },
    close() {
      if (database.open) database.close();
    },
  });
}
