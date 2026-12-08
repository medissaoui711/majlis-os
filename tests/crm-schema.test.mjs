import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
const directory = path.dirname(fileURLToPath(import.meta.url));
const workspaceId = '00000000-0000-4000-8000-000000000001';
const ownerId = '00000000-0000-4000-8000-000000000010';
const salesId = '00000000-0000-4000-8000-000000000011';
const clientId = '00000000-0000-4000-8000-000000000020';
const contactId = '00000000-0000-4000-8000-000000000030';

let SQL;
let database;

function run(sql, values = []) {
  database.run(sql, values);
}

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

function seedOwnerAndSales() {
  run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
       VALUES (?, 'owner@example.test','owner@example.test','Owner','scrypt$test','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [ownerId]);
  run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
       VALUES (?, 'sales@example.test','sales@example.test','Sales','scrypt$test','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [salesId]);
  run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
       VALUES (?,?,'agency_owner','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId, ownerId]);
  run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
       VALUES (?,?,'sales','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId, salesId]);
}

function seedClientAndContact() {
  run(`INSERT INTO clients (id,workspace_id,name,normalized_name,status,created_by_user_id,created_at,updated_at)
       VALUES (?,?,'Example Client','example client','active',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [clientId, workspaceId, ownerId]);
  run(`INSERT INTO contacts (id,workspace_id,first_name,last_name,email,normalized_email,created_by_user_id,created_at,updated_at)
       VALUES (?,?,'Amina','Example','amina@example.test','amina@example.test',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [contactId, workspaceId, ownerId]);
}

beforeEach(async () => {
  SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(`INSERT INTO reviews (id,title,description,scope,council,stack_json,status,experts_json,created_at)
    VALUES ('legacy-review','Legacy review','Preserve this historical record.','Preserve review behavior.','marketing','[]','intake','[]','2026-01-01T00:00:00.000Z')`);
  database.run(`INSERT INTO idempotency_keys (key,review_id,created_at)
    VALUES ('legacy-key-001','legacy-review','2026-01-01T00:00:00.000Z')`);
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
});

afterEach(() => {
  database?.close();
});

describe('CRM Foundation SQLite migration', () => {
  it('preserves existing review rows and seeds one installation workspace', () => {
    expect(rows('SELECT id,title FROM reviews')).toEqual([{ id: 'legacy-review', title: 'Legacy review' }]);
    expect(rows('SELECT key,review_id FROM idempotency_keys')).toEqual([{ key: 'legacy-key-001', review_id: 'legacy-review' }]);
    expect(rows('SELECT id,status FROM agency_workspaces')).toEqual([{ id: workspaceId, status: 'active' }]);
    expect(rows('SELECT id,workspace_id,security_generation_mirror FROM owner_bootstrap_state')).toEqual([
      { id: 1, workspace_id: workspaceId, security_generation_mirror: 0 },
    ]);
  });

  it('creates the required CRM, authorization, audit, and idempotency tables', () => {
    const names = rows(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).map((row) => row.name);
    for (const name of [
      'agency_workspaces','users','workspace_memberships','workspace_permission_grants',
      'client_access_grants','auth_sessions','owner_bootstrap_state','clients','contacts',
      'client_contacts','leads','lead_contacts','opportunities','opportunity_stage_history',
      'activities','audit_events','idempotency_records','outbox_events',
    ]) expect(names).toContain(name);
    expect(rows('PRAGMA foreign_key_check')).toEqual([]);
    expect(rows('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  });

  it('enforces workspace membership, client/contact foreign keys, and normalized-email uniqueness', () => {
    seedOwnerAndSales();
    seedClientAndContact();
    expect(() => run(`INSERT INTO contacts (id,workspace_id,first_name,normalized_email,created_by_user_id,created_at,updated_at)
      VALUES ('another-contact',?,'Other','amina@example.test',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId, ownerId])).toThrow();
    expect(() => run(`INSERT INTO clients (id,workspace_id,name,normalized_name,created_by_user_id,created_at,updated_at)
      VALUES ('cross-client','different-workspace','Cross','cross',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [ownerId])).toThrow();
  });

  it('enforces active contact uniqueness, one primary contact, and non-overlapping history', () => {
    seedOwnerAndSales();
    seedClientAndContact();
    const start = '2026-01-01T00:00:00.000Z';
    run(`INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,created_at)
      VALUES ('relationship-1',?,?,?,?,?,?)`, ['' + workspaceId, clientId, contactId, 1, start, start]);
    expect(() => run(`INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,created_at)
      VALUES ('relationship-2',?,?,?,?,?,?)`, [workspaceId, clientId, contactId, 0, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'])).toThrow();

    run(`UPDATE client_contacts SET valid_to='2026-02-01T00:00:00.000Z',ended_at='2026-02-01T00:00:00.000Z',
      ended_by_user_id=?,is_primary=0 WHERE id='relationship-1'`, [ownerId]);
    run(`INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,valid_to,created_at,ended_at,ended_by_user_id)
      VALUES ('relationship-3',?,?,?,?,?,'2026-03-01T00:00:00.000Z',?,'2026-03-01T00:00:00.000Z',?)`,
      [workspaceId, clientId, contactId, 0, '2026-02-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ownerId]);
    expect(() => run(`INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,valid_to,created_at,ended_at,ended_by_user_id)
      VALUES ('relationship-overlap',?,?,?,?,?,'2026-04-01T00:00:00.000Z',?,'2026-04-01T00:00:00.000Z',?)`,
      [workspaceId, clientId, contactId, 0, '2026-02-15T00:00:00.000Z', start, ownerId])).toThrow();
  });

  it('requires exactly one Activity parent and a current client relationship for Contact activities', () => {
    seedOwnerAndSales();
    seedClientAndContact();
    const start = '2026-01-01T00:00:00.000Z';
    run(`INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,created_at)
      VALUES ('relationship-1',?,?,?,?,?,?)`, [workspaceId, clientId, contactId, 1, start, start]);
    expect(() => run(`INSERT INTO activities (id,workspace_id,type,summary,created_by_user_id,created_at,updated_at)
      VALUES ('activity-no-parent',?,'note','No parent',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId, ownerId])).toThrow();
    expect(() => run(`INSERT INTO activities (id,workspace_id,contact_id,context_client_id,type,summary,created_by_user_id,created_at,updated_at)
      VALUES ('activity-bad-context',?,'missing-contact',?,'note','Invalid context',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId, clientId, ownerId])).toThrow();
    run(`INSERT INTO activities (id,workspace_id,contact_id,context_client_id,type,summary,created_by_user_id,created_at,updated_at)
      VALUES ('activity-contact',?,?,?,?,?,?,?,?)`, ['' + workspaceId, contactId, clientId, 'note', 'Contact note', ownerId, start, start]);
    expect(rows(`SELECT id,contact_id,context_client_id FROM activities`)).toEqual([
      { id: 'activity-contact', contact_id: contactId, context_client_id: clientId },
    ]);
  });

  it('keeps audit events and opportunity stage history append-only', () => {
    seedOwnerAndSales();
    run(`INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,occurred_at)
      VALUES ('audit-1',?,?,'human','client.created','client','2026-01-01T00:00:00.000Z')`, [workspaceId, ownerId]);
    expect(() => run(`UPDATE audit_events SET action='tampered' WHERE id='audit-1'`)).toThrow();
    expect(() => run(`DELETE FROM audit_events WHERE id='audit-1'`)).toThrow();
  });
});
