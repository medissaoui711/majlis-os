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
const clientId = '00000000-0000-4000-8000-000000000020';
const contactId = '00000000-0000-4000-8000-000000000030';
let database;
let store;

function run(sql, values = []) { database.run(sql, values); }
function rows(sql, values = []) {
  const statement = database.prepare(sql);
  try { statement.bind(values); const result=[]; while(statement.step()) result.push(statement.getAsObject()); return result; }
  finally { statement.free(); }
}
const owner = { actorId: ownerId, workspaceId, role: 'agency_owner', permissions: [] };
function meta(key, route, hash = 'a'.repeat(64)) {
  return { workspaceId, actorId: ownerId, role: 'agency_owner', method: 'POST', route, key, requestHash: hash, now: '2026-01-02T00:00:00.000Z' };
}

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES (?,?,?,?,'hash','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [ownerId,'owner@example.test','owner@example.test','Owner']);
  run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES (?,?, 'agency_owner','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,ownerId]);
  run(`INSERT INTO clients (id,workspace_id,name,normalized_name,created_by_user_id,created_at,updated_at)
    VALUES (?,?, 'Activity Client','activity client',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [clientId,workspaceId,ownerId]);
  run(`INSERT INTO contacts (id,workspace_id,first_name,email,normalized_email,created_by_user_id,created_at,updated_at)
    VALUES (?,?, 'Contact','contact@example.test','contact@example.test',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [contactId,workspaceId,ownerId]);
  store = createCrmStore(() => database, () => {});
});

afterEach(() => database?.close());

describe('CRM Activity lifecycle', () => {
  it('creates, updates and completes a Contact Activity while enforcing current relationship scope', () => {
    store.linkClientContact({
      actor: owner, clientId, contactId, relationshipTitle: 'Decision maker',
      isPrimary: true, isBillingContact: false, validFrom: '2026-01-01T00:00:00.000Z',
      idempotency: meta('activity-link-contact-0001', `/clients/${clientId}/contacts`),
      relationshipId: 'activity-client-contact-1', auditId: 'activity-link-audit',
    });
    const created = store.createActivity({
      actor: owner, parent: { type: 'contact', id: contactId, clientId },
      type: 'note', summary: 'Initial relationship note.',
      dueAt: '2026-01-05T12:00:00.000Z', reason: 'First contact logged.',
      idempotency: meta('activity-create-000001', '/activities','b'.repeat(64)),
      activityId: 'activity-1', auditId: 'activity-create-audit',
    });
    expect(created.status).toBe(201);
    expect(rows('SELECT lead_id,client_id,contact_id,context_client_id,opportunity_id FROM activities')).toEqual([
      { lead_id: null, client_id: null, contact_id: contactId, context_client_id: clientId, opportunity_id: null },
    ]);
    expect(store.getActivity({ actor: owner, activityId: 'activity-1' })).not.toBeNull();

    const updated = store.updateActivity({
      actor: owner, activityId: 'activity-1', expectedVersion: 1,
      changes: { type: 'call', summary: 'Follow-up call completed.' },
      idempotency: meta('activity-update-0001','/activities/activity-1','c'.repeat(64)),
      auditId: 'activity-update-audit',
    });
    expect(updated.body.data.activity).toMatchObject({ type: 'call', summary: 'Follow-up call completed.', version: 2 });

    const completed = store.completeActivity({
      actor: owner, activityId: 'activity-1', reason: 'Action completed.',
      idempotency: meta('activity-complete-0001','/activities/activity-1/complete','d'.repeat(64)),
      auditId: 'activity-complete-audit',
    });
    expect(completed.body.data.completedByUserId).toBe(ownerId);
    const repeated = store.completeActivity({
      actor: owner, activityId: 'activity-1', reason: 'Repeated request.',
      idempotency: meta('activity-complete-0002','/activities/activity-1/complete','e'.repeat(64)),
      auditId: 'activity-complete-audit-2',
    });
    expect(repeated.body.data.completedAt).toBe(completed.body.data.completedAt);
    expect(rows("SELECT id FROM audit_events WHERE action = 'activity.completed'")).toHaveLength(1);

    store.unlinkClientContact({
      actor: owner, clientId, contactId, reason: 'Relationship ended.',
      idempotency: meta('activity-unlink-contact-01',`/clients/${clientId}/contacts/${contactId}`,'f'.repeat(64)),
      auditId: 'activity-unlink-audit',
    });
    expect(store.getActivity({ actor: owner, activityId: 'activity-1' })).toBeNull();
    expect(store.listActivities({ actor: owner })).toHaveLength(0);
    expect(() => store.completeActivity({
      actor: owner, activityId: 'activity-1', reason: 'Cannot complete after unlink.',
      idempotency: meta('activity-complete-0003','/activities/activity-1/complete','1'.repeat(64)),
      auditId: 'activity-complete-audit-3',
    })).toThrow(/Activity was not found/);
  });
});
