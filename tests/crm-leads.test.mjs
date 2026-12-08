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
const otherSalesId = '00000000-0000-4000-8000-000000000012';

let database;
let store;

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

function seedMember(id, email, role) {
  run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES (?,?,?,?,'scrypt$test','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  [id, email, email, role]);
  run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES (?,?,?,'active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId, id, role]);
}

function meta(key, route, requestHash = 'a'.repeat(64)) {
  return {
    workspaceId, actorId: salesId, role: 'sales', method: 'POST', route, key,
    requestHash, now: '2026-01-02T00:00:00.000Z',
  };
}

const salesActor = { actorId: salesId, workspaceId, role: 'sales', permissions: [] };
const ownerActor = { actorId: ownerId, workspaceId, role: 'agency_owner', permissions: [] };

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  seedMember(ownerId, 'owner@example.test', 'agency_owner');
  seedMember(salesId, 'sales@example.test', 'sales');
  seedMember(otherSalesId, 'other-sales@example.test', 'sales');
  store = createCrmStore(() => database, () => {});
});

afterEach(() => database?.close());

describe('CRM lead repository', () => {
  it('creates a lead and primary contact with server-derived ownership', () => {
    const result = store.createLead({
      actor: salesActor,
      payload: {
        companyName: 'Example Studio', source: 'referral',
        needSummary: 'Needs social media strategy.',
        primaryContact: { firstName: 'Amina', lastName: 'Example', email: 'Amina@Example.test' },
      },
      idempotency: meta('lead-create-00000001', '/leads'),
      ids: {
        leadId: 'lead-0001', contactId: 'contact-0001',
        leadContactId: 'lead-contact-0001', auditId: 'audit-0001',
      },
    });
    expect(result.status).toBe(201);
    expect(result.body.data.lead.ownerUserId).toBe(salesId);
    expect(result.body.data.lead.status).toBe('new');
    expect(rows('SELECT normalized_email FROM contacts')).toEqual([{ normalized_email: 'amina@example.test' }]);
    expect(rows('SELECT action FROM audit_events')).toEqual([{ action: 'lead.created' }]);
  });

  it('replays the original response and rejects idempotency-key body changes', () => {
    const payload = { companyName: 'Replay Studio', source: 'website' };
    const first = store.createLead({
      actor: salesActor, payload, idempotency: meta('lead-create-00000002', '/leads'),
      ids: { leadId: 'lead-0002', contactId: 'contact-0002', leadContactId: 'link-0002', auditId: 'audit-0002' },
    });
    const replay = store.createLead({
      actor: salesActor, payload, idempotency: meta('lead-create-00000002', '/leads'),
      ids: { leadId: 'unused-lead', contactId: 'unused-contact', leadContactId: 'unused-link', auditId: 'unused-audit' },
    });
    expect(replay.replayed).toBe(true);
    expect(replay.body).toEqual(first.body);
    expect(rows('SELECT id FROM leads')).toHaveLength(1);
    expect(() => store.createLead({
      actor: salesActor, payload: { companyName: 'Changed Studio', source: 'website' },
      idempotency: meta('lead-create-00000002', '/leads', 'b'.repeat(64)),
      ids: { leadId: 'unused-2', contactId: 'unused-2c', leadContactId: 'unused-2l', auditId: 'unused-2a' },
    })).toThrow(/different request body/);
  });

  it('enforces assigned-lead visibility for Sales and workspace-wide visibility only for Owner', () => {
    store.createLead({
      actor: salesActor, payload: { companyName: 'Assigned Studio', source: 'referral' },
      idempotency: meta('lead-create-00000003', '/leads'),
      ids: { leadId: 'lead-0003', contactId: 'contact-0003', leadContactId: 'link-0003', auditId: 'audit-0003' },
    });
    expect(store.getLead({ workspaceId, actorId: otherSalesId, role: 'sales', permissions: [], leadId: 'lead-0003' })).toBeNull();
    expect(store.getLead({ workspaceId, actorId: ownerId, role: 'agency_owner', permissions: [], leadId: 'lead-0003' }).id).toBe('lead-0003');
  });

  it('enforces optimistic version checks and lead lifecycle requirements', () => {
    store.createLead({
      actor: salesActor,
      payload: { companyName: 'Lifecycle Studio', source: 'referral', primaryContact: { firstName: 'Amina', email: 'a@example.test' } },
      idempotency: meta('lead-create-00000004', '/leads'),
      ids: { leadId: 'lead-0004', contactId: 'contact-0004', leadContactId: 'link-0004', auditId: 'audit-0004' },
    });
    const updated = store.updateLead({
      actor: salesActor, leadId: 'lead-0004', expectedVersion: 1,
      changes: { needSummary: 'Qualified digital marketing requirement.' },
      idempotency: meta('lead-update-00000004', '/leads/lead-0004', 'c'.repeat(64)), auditId: 'audit-0005',
    });
    expect(updated.body.data.lead.version).toBe(2);
    expect(() => store.updateLead({
      actor: salesActor, leadId: 'lead-0004', expectedVersion: 1,
      changes: { needSummary: 'Stale update.' },
      idempotency: meta('lead-update-00000005', '/leads/lead-0004', 'd'.repeat(64)), auditId: 'audit-0006',
    })).toThrow(/changed since it was loaded/);

    const qualifying = store.transitionLead({
      actor: salesActor, leadId: 'lead-0004', expectedVersion: 2, toStatus: 'qualifying',
      reason: 'Initial qualification started.',
      idempotency: meta('lead-transition-0000001', '/leads/lead-0004/transitions', 'e'.repeat(64)), auditId: 'audit-0007',
    });
    expect(qualifying.body.data.lead.status).toBe('qualifying');
    const qualified = store.transitionLead({
      actor: salesActor, leadId: 'lead-0004', expectedVersion: 3, toStatus: 'qualified',
      reason: 'Contactable decision maker and need confirmed.',
      qualificationOutcome: 'Suitable for agency services.',
      idempotency: meta('lead-transition-0000002', '/leads/lead-0004/transitions', 'f'.repeat(64)), auditId: 'audit-0008',
    });
    expect(qualified.body.data.lead.status).toBe('qualified');
    expect(() => store.transitionLead({
      actor: salesActor, leadId: 'lead-0004', expectedVersion: 4, toStatus: 'converted',
      reason: 'Attempt direct conversion.',
      idempotency: meta('lead-transition-0000003', '/leads/lead-0004/transitions', '1'.repeat(64)), auditId: 'audit-0009',
    })).toThrow(/not allowed/);
  });

  it('rejects duplicate normalized contact emails without creating a second lead', () => {
    const create = (leadId, key, auditId, email) => store.createLead({
      actor: salesActor,
      payload: { companyName: leadId, source: 'referral', primaryContact: { firstName: 'Contact', email } },
      idempotency: meta(key, '/leads', leadId.endsWith('1') ? '1'.repeat(64) : '2'.repeat(64)),
      ids: { leadId, contactId: `contact-${leadId}`, leadContactId: `link-${leadId}`, auditId },
    });
    create('lead-dup-1', 'lead-create-00000005', 'audit-0010', 'shared@example.test');
    expect(() => create('lead-dup-2', 'lead-create-00000006', 'audit-0011', 'SHARED@example.test')).toThrow(/already exists/);
    expect(rows('SELECT id FROM leads')).toHaveLength(1);
    expect(rows('SELECT id FROM contacts')).toHaveLength(1);
  });

  it('converts a qualified lead atomically with client, contact relationship, opportunity, audit and outbox', () => {
    store.createLead({
      actor: salesActor,
      payload: { companyName: 'Convert Studio', source: 'referral', primaryContact: { firstName: 'Amina', email: 'convert@example.test' } },
      idempotency: meta('lead-create-00000007', '/leads'),
      ids: { leadId: 'lead-convert-1', contactId: 'contact-convert-1', leadContactId: 'link-convert-1', auditId: 'audit-convert-1' },
    });
    store.transitionLead({
      actor: salesActor, leadId: 'lead-convert-1', expectedVersion: 1, toStatus: 'qualifying',
      reason: 'Qualification started.',
      idempotency: meta('lead-transition-0000004', '/leads/lead-convert-1/transitions', '2'.repeat(64)), auditId: 'audit-convert-2',
    });
    store.transitionLead({
      actor: salesActor, leadId: 'lead-convert-1', expectedVersion: 2, toStatus: 'qualified',
      reason: 'Contactable decision maker and need confirmed.',
      qualificationOutcome: 'Qualified marketing requirement.',
      idempotency: meta('lead-transition-0000005', '/leads/lead-convert-1/transitions', '3'.repeat(64)), auditId: 'audit-convert-3',
    });
    expect(() => store.convertLead({
      actor: salesActor, leadId: 'lead-convert-1',
      payload: { client: { name: 'Convert Studio' }, createInitialOpportunity: false, reason: 'Qualified.' },
      idempotency: meta('lead-convert-0000001', '/leads/lead-convert-1/convert', '4'.repeat(64)),
      ids: { clientId: 'client-blocked', opportunityId: 'opp-blocked', stageHistoryId: 'history-blocked', auditLeadAuditId: 'audit-blocked-1', auditClientAuditId: 'audit-blocked-2', auditOpportunityAuditId: 'audit-blocked-3', outboxId: 'outbox-blocked' },
    })).toThrow(/lead.convert permission/);

    run(`INSERT INTO workspace_permission_grants (
      id,workspace_id,subject_user_id,permission_key,granted_by_user_id,status,created_at,reason
    ) VALUES ('grant-convert',?,?,'lead.convert',?,'active','2026-01-01T00:00:00.000Z','ITRB-approved test grant')`, [workspaceId, salesId, ownerId]);
    const converted = store.convertLead({
      actor: { ...salesActor, permissions: ['lead.convert'] },
      leadId: 'lead-convert-1',
      payload: {
        client: { name: 'Convert Studio' }, websiteHost: 'convert.example.test',
        matchExistingClientId: null, createInitialOpportunity: true,
        opportunity: { name: 'Initial engagement', amountMinor: null, currency: null, expectedCloseDate: null },
        reason: 'Lead qualified and accepted for discovery.',
      },
      idempotency: meta('lead-convert-0000002', '/leads/lead-convert-1/convert', '5'.repeat(64)),
      ids: {
        clientId: 'client-convert-1', opportunityId: 'opportunity-convert-1',
        stageHistoryId: 'history-convert-1', auditLeadAuditId: 'audit-convert-4',
        auditClientAuditId: 'audit-convert-5', auditOpportunityAuditId: 'audit-convert-6',
        outboxId: 'outbox-convert-1',
      },
    });
    expect(converted.status).toBe(200);
    expect(converted.body.data.lead.status).toBe('converted');
    expect(converted.body.data.client.id).toBe('client-convert-1');
    expect(converted.body.data.opportunity.stage).toBe('discovery');
    expect(rows('SELECT client_id,contact_id,is_primary FROM client_contacts')).toEqual([
      { client_id: 'client-convert-1', contact_id: 'contact-convert-1', is_primary: 1 },
    ]);
    expect(rows('SELECT event_type,aggregate_id FROM outbox_events')).toEqual([
      { event_type: 'lead.converted', aggregate_id: 'lead-convert-1' },
    ]);
    expect(rows("SELECT action FROM audit_events WHERE action LIKE 'lead.%' OR action LIKE 'client.%' OR action LIKE 'opportunity.%'")).toHaveLength(6);
  });


  it('rechecks record visibility before replaying an idempotent response', () => {
    const payload = { companyName: 'Replay Visibility Studio', source: 'referral' };
    const idempotency = meta('lead-create-visibility-0001', '/leads');
    idempotency.reauthorizeReplay = (_database, response) => store.authorizeIdempotencyReplay({
      actor: salesActor, route: '/leads', response, now: '2026-01-02T00:00:00.000Z',
    });
    const created = store.createLead({
      actor: salesActor, payload, idempotency,
      ids: { leadId: 'lead-visibility-1', contactId: 'contact-unused', leadContactId: 'link-unused', auditId: 'audit-visibility' },
    });
    run('UPDATE leads SET owner_user_id = ? WHERE id = ?', [otherSalesId, created.body.data.lead.id]);
    expect(() => store.createLead({
      actor: salesActor, payload, idempotency,
      ids: { leadId: 'unused-lead', contactId: 'unused-contact', leadContactId: 'unused-link', auditId: 'unused-audit' },
    })).toThrow(/no longer available to this actor/);
  });


  it('allows an Idempotency-Key to be reused only after its retention window expires', () => {
    const payload = { companyName: 'Expired Key Studio', source: 'referral' };
    const idempotency = meta('lead-expired-key-0001', '/leads');
    const first = store.createLead({
      actor: salesActor, payload, idempotency,
      ids: { leadId: 'lead-expired-first', contactId: 'contact-expired-first', leadContactId: 'link-expired-first', auditId: 'audit-expired-first' },
    });
    run("UPDATE idempotency_records SET expires_at = '2026-01-01T00:00:00.000Z' WHERE idempotency_key = ?", [idempotency.key]);
    const second = store.createLead({
      actor: salesActor, payload, idempotency,
      ids: { leadId: 'lead-expired-second', contactId: 'contact-expired-second', leadContactId: 'link-expired-second', auditId: 'audit-expired-second' },
    });
    expect(first.body.data.lead.id).not.toBe(second.body.data.lead.id);
    expect(rows('SELECT id FROM leads WHERE company_name = ?', ['Expired Key Studio'])).toHaveLength(2);
  });

});
