import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCrmStore } from '../server/storage/crm-store.mjs';

const require = createRequire(import.meta.url);
const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
const directory = path.dirname(fileURLToPath(import.meta.url));
const workspaceId = '00000000-0000-4000-8000-000000000001';
const ownerId = '00000000-0000-4000-8000-000000000010';
let database;
let store;

function rows(sql, values = []) {
  const statement = database.prepare(sql);
  try {
    statement.bind(values);
    const result = [];
    while (statement.step()) result.push(statement.getAsObject());
    return result;
  } finally {
    statement.free();
  }
}

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  store = createCrmStore(() => database, () => {});
});

afterEach(() => database?.close());

describe('offline owner bootstrap and recovery', () => {
  it('bootstraps once, blocks access during recovery, advances generation and revokes old sessions', () => {
    const at = '2026-01-01T00:00:00.000Z';
    store.bootstrapOwner({
      userId: ownerId, email: 'owner@example.test', normalizedEmail: 'owner@example.test',
      displayName: 'Agency Owner', passwordHash: 'old-password-hash', at, auditId: 'audit-bootstrap',
    }, {
      secretHash: 'a'.repeat(64), generation: 0, expiresAt: '2026-01-04T00:00:00.000Z',
    });
    expect(() => store.bootstrapOwner({
      userId: 'second-owner', email: 'second@example.test', normalizedEmail: 'second@example.test',
      displayName: 'Second Owner', passwordHash: 'another-hash', at, auditId: 'audit-bootstrap-2',
    }, {
      secretHash: 'b'.repeat(64), generation: 0, expiresAt: '2026-01-04T00:00:00.000Z',
    })).toThrow(/already been completed/);

    store.createSession({
      id: 'owner-session-1', userId: ownerId, tokenHash: 'c'.repeat(64), csrfTokenHash: 'd'.repeat(64),
      securityGeneration: 0, createdAt: at, expiresAt: '2026-01-01T08:00:00.000Z',
      workspaceId, auditId: 'audit-session',
    });

    const prepared = store.prepareOwnerRecovery({
      operationId: 'recovery-operation-0001', secretHash: 'a'.repeat(64),
      newPasswordHash: 'new-password-hash', newRecoverySecretHash: 'e'.repeat(64),
      newRecoverySecretExpiresAt: '2026-01-08T00:00:00.000Z',
      now: '2026-01-02T00:00:00.000Z', auditId: 'audit-recovery-start', backupHash: 'f'.repeat(64),
    });
    expect(prepared).toMatchObject({ generation: 1, resumed: false, workspaceId, ownerUserId: ownerId });
    expect(store.getOwnerRecoveryState().pending_recovery_operation_id).toBe('recovery-operation-0001');

    const resumed = store.prepareOwnerRecovery({
      operationId: 'recovery-operation-0001', secretHash: 'wrong-hash',
      newPasswordHash: 'ignored', newRecoverySecretHash: 'ignored',
      newRecoverySecretExpiresAt: '2026-01-08T00:00:00.000Z',
      now: '2026-01-02T00:00:00.000Z', auditId: 'audit-recovery-resume', backupHash: 'f'.repeat(64),
    });
    expect(resumed.resumed).toBe(true);
    expect(() => store.prepareOwnerRecovery({
      operationId: 'different-operation-0002', secretHash: 'a'.repeat(64),
      newPasswordHash: 'ignored', newRecoverySecretHash: 'ignored',
      newRecoverySecretExpiresAt: '2026-01-08T00:00:00.000Z',
      now: '2026-01-02T00:00:00.000Z', auditId: 'audit-recovery-conflict', backupHash: 'f'.repeat(64),
    })).toThrow(/must be resumed first/);

    const completed = store.completeOwnerRecovery({
      operationId: 'recovery-operation-0001', generation: 1,
      now: '2026-01-02T00:10:00.000Z', auditId: 'audit-recovery-complete', backupHash: 'f'.repeat(64),
    });
    expect(completed).toMatchObject({ workspaceId, ownerUserId: ownerId, generation: 1 });
    expect(rows('SELECT password_hash FROM users WHERE id = ?', [ownerId])).toEqual([{ password_hash: 'new-password-hash' }]);
    expect(rows('SELECT revoked_at FROM auth_sessions WHERE id = ?', ['owner-session-1'])).toEqual([{ revoked_at: '2026-01-02T00:10:00.000Z' }]);
    expect(store.getOwnerRecoveryState()).toMatchObject({
      security_generation_mirror: 1,
      recovery_secret_generation: 1,
      recovery_secret_hash: 'e'.repeat(64),
      recovery_secret_used_at: null,
      pending_recovery_operation_id: null,
      pending_recovery_generation: null,
      pending_password_hash: null,
      pending_recovery_secret_hash: null,
    });
    expect(rows("SELECT action FROM audit_events WHERE action LIKE 'owner.%' ORDER BY occurred_at")).toHaveLength(3);
  });
});
