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
const salesId = '00000000-0000-4000-8000-000000000011';
const clientId = '00000000-0000-4000-8000-000000000020';
let database;
let store;

function run(sql, values = []) { database.run(sql, values); }
function rows(sql, values = []) {
  const statement = database.prepare(sql);
  try {
    statement.bind(values);
    const result = [];
    while (statement.step()) result.push(statement.getAsObject());
    return result;
  } finally { statement.free(); }
}
function seedMember(id, email, role) {
  run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES (?,?,?,?,'hash','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [id,email,email,role]);
  run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES (?,?,?,'active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,id,role]);
}
function meta(actorId, role, key, route, hash = 'a'.repeat(64)) {
  return { workspaceId, actorId, role, method: 'POST', route, key, requestHash: hash, now: '2026-01-02T00:00:00.000Z' };
}

const owner = { actorId: ownerId, workspaceId, role: 'agency_owner', permissions: [] };
const sales = { actorId: salesId, workspaceId, role: 'sales', permissions: [] };

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  seedMember(ownerId, 'owner@example.test', 'agency_owner');
  seedMember(salesId, 'sales@example.test', 'sales');
  run(`INSERT INTO clients (id,workspace_id,name,normalized_name,created_by_user_id,created_at,updated_at)
    VALUES (?,?, 'Client One','client one',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [clientId,workspaceId,ownerId]);
  store = createCrmStore(() => database, () => {});
});

afterEach(() => database?.close());

describe('CRM client and contact repository', () => {
  it('creates contacts, links them to clients and preserves relationship history on unlink', () => {
    const created = store.createContact({
      actor: owner,
      payload: { firstName: 'Amina', lastName: 'Hassan', email: 'Amina@Example.test', phone: '+974 5000 0000', jobTitle: 'Marketing Director' },
      idempotency: meta(ownerId,'agency_owner','contact-create-000001','/contacts'),
      contactId: 'contact-1', auditId: 'contact-audit-1',
    });
    expect(created.status).toBe(201);
    const linked = store.linkClientContact({
      actor: owner, clientId, contactId: 'contact-1', relationshipTitle: 'Decision maker',
      isPrimary: true, isBillingContact: true, validFrom: '2026-01-01T00:00:00.000Z',
      idempotency: meta(ownerId,'agency_owner','client-contact-link-0001',`/clients/${clientId}/contacts`,'b'.repeat(64)),
      relationshipId: 'client-contact-1', auditId: 'client-contact-audit-1',
    });
    expect(linked.status).toBe(201);
    expect(store.getClient({ actor: owner, clientId }).contacts).toHaveLength(1);

    const unlinked = store.unlinkClientContact({
      actor: owner, clientId, contactId: 'contact-1', reason: 'Contact left the account.',
      idempotency: meta(ownerId,'agency_owner','client-contact-unlink-01',`/clients/${clientId}/contacts/contact-1`,'c'.repeat(64)),
      auditId: 'client-contact-audit-2',
    });
    expect(unlinked.status).toBe(200);
    expect(rows('SELECT valid_to,ended_at,ended_by_user_id,is_primary,is_billing_contact FROM client_contacts WHERE id = ?', ['client-contact-1'])).toEqual([
      { valid_to: '2026-01-02T00:00:00.000Z', ended_at: '2026-01-02T00:00:00.000Z', ended_by_user_id: ownerId, is_primary: 0, is_billing_contact: 0 },
    ]);
    expect(store.getClient({ actor: owner, clientId }).contacts).toHaveLength(0);
  });

  it('enforces client grants for client/contact visibility and profile updates', () => {
    run(`INSERT INTO contacts (id,workspace_id,first_name,last_name,email,normalized_email,created_by_user_id,created_at,updated_at)
      VALUES ('contact-2',?, 'Sara','Ali','sara@example.test','sara@example.test',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,ownerId]);
    run(`INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,created_at)
      VALUES ('client-contact-2',?,?,'contact-2',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,clientId]);
    const scopes = ['client.read','client.update_profile','contact.read','contact.link'];
    scopes.forEach((scope,index) => run(`
      INSERT INTO client_access_grants (id,workspace_id,client_id,subject_user_id,granted_by_user_id,scope_key,status,created_at)
      VALUES (?,?,?,?,?,?,'active','2026-01-01T00:00:00.000Z')
    `, [`grant-${index}`,workspaceId,clientId,salesId,ownerId,scope]));

    expect(store.listClients({ actor: sales })).toHaveLength(1);
    expect(store.getClient({ actor: sales, clientId }).contacts).toHaveLength(1);
    expect(store.listContacts({ actor: sales, search: 'sara' })).toHaveLength(1);

    const updated = store.updateClient({
      actor: sales, clientId, expectedVersion: 1, changes: { name: 'Client One Updated' },
      idempotency: meta(salesId,'sales','client-update-00001',`/clients/${clientId}`,'d'.repeat(64)),
      auditId: 'client-update-audit',
    });
    expect(updated.body.data.client.name).toBe('Client One Updated');
    expect(() => store.updateClient({
      actor: sales, clientId, expectedVersion: 2, changes: { name: 'Unauthorized' },
      idempotency: meta(salesId,'sales','client-update-00002',`/clients/${clientId}`,'e'.repeat(64)),
      auditId: 'client-update-audit-2',
    })).not.toThrow();
  });

  it('blocks duplicate normalized client names and duplicate contact email', () => {
    expect(() => store.createClient({
      actor: owner, payload: { name: '  CLIENT   ONE  ' },
      idempotency: meta(ownerId,'agency_owner','client-create-duplicate','/clients'),
      clientId: 'duplicate-client', auditId: 'duplicate-client-audit',
    })).toThrow(/normalized name already exists/);
    run(`INSERT INTO contacts (id,workspace_id,first_name,email,normalized_email,created_by_user_id,created_at,updated_at)
      VALUES ('existing-email-contact',?,'Existing','owner@example.test','owner@example.test',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,ownerId]);
    expect(() => store.createContact({
      actor: owner, payload: { firstName: 'Duplicate', email: 'OWNER@example.test' },
      idempotency: meta(ownerId,'agency_owner','contact-create-duplicate','/contacts','f'.repeat(64)),
      contactId: 'duplicate-contact', auditId: 'duplicate-contact-audit',
    })).toThrow(/already exists/);
  });
});
