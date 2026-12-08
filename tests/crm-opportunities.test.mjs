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
let database;
let store;

function run(sql, values = []) { database.run(sql, values); }
function rows(sql, values = []) {
  const statement = database.prepare(sql);
  try { statement.bind(values); const result=[]; while(statement.step()) result.push(statement.getAsObject()); return result; }
  finally { statement.free(); }
}
function seedMember(id,email,role) {
  run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES (?,?,?,?,'hash','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [id,email,email,role]);
  run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES (?,?,?,'active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,id,role]);
}
function meta(actorId,role,key,route,hash='a'.repeat(64)) {
  return { workspaceId,actorId,role,method:'POST',route,key,requestHash:hash,now:'2026-01-02T00:00:00.000Z' };
}
const owner = { actorId: ownerId, workspaceId, role: 'agency_owner', permissions: [] };
const sales = { actorId: salesId, workspaceId, role: 'sales', permissions: ['lead.convert'] };

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  seedMember(ownerId,'owner@example.test','agency_owner');
  seedMember(salesId,'sales@example.test','sales');
  run(`INSERT INTO workspace_permission_grants (id,workspace_id,subject_user_id,permission_key,granted_by_user_id,status,created_at,reason)
    VALUES ('grant-convert',?,?,'lead.convert',?,'active','2026-01-01T00:00:00.000Z','Sales conversion test')`, [workspaceId,salesId,ownerId]);
  store = createCrmStore(() => database, () => {});
});

afterEach(() => database?.close());

describe('CRM opportunity pipeline', () => {
  it('creates opportunities through conversion, updates commercial fields and records immutable stage history', () => {
    const lead = store.createLead({
      actor: owner, payload: { companyName: 'Opportunity Client', source: 'referral' },
      idempotency: meta(ownerId,'agency_owner','opportunity-lead-create-001','/leads'),
      ids: { leadId: 'opportunity-lead-1', contactId: 'opportunity-contact-1', leadContactId: 'opportunity-link-1', auditId: 'opportunity-lead-audit' },
    });
    const qualifying = store.transitionLead({
      actor: owner, leadId: lead.body.data.lead.id, expectedVersion: 1, toStatus: 'qualifying',
      reason: 'Qualification started.',
      idempotency: meta(ownerId,'agency_owner','opportunity-lead-qualifying','/leads/opportunity-lead-1/transitions','b'.repeat(64)),
      auditId: 'opportunity-lead-qualifying-audit',
    });
    store.transitionLead({
      actor: owner, leadId: lead.body.data.lead.id, expectedVersion: qualifying.body.data.lead.version,
      toStatus: 'qualified', qualificationOutcome: 'Fit, need and budget confirmed.',
      reason: 'Qualification completed.',
      idempotency: meta(ownerId,'agency_owner','opportunity-lead-qualified','/leads/opportunity-lead-1/transitions','c'.repeat(64)),
      auditId: 'opportunity-lead-qualified-audit',
    });
    const converted = store.convertLead({
      actor: owner, leadId: lead.body.data.lead.id,
      payload: {
        client: { name: 'Opportunity Client' }, websiteHost: null, createInitialOpportunity: true,
        opportunity: { name: 'Digital marketing engagement', amountMinor: null, currency: null, expectedCloseDate: null },
        reason: 'Qualified opportunity created from lead conversion.',
      },
      idempotency: meta(ownerId,'agency_owner','opportunity-convert-001','/leads/opportunity-lead-1/convert','d'.repeat(64)),
      ids: {
        clientId: 'opportunity-client-1', opportunityId: 'opportunity-1',
        auditLeadAuditId: 'opportunity-lead-convert-audit', auditClientAuditId: 'opportunity-client-convert-audit',
        auditOpportunityAuditId: 'opportunity-convert-audit', outboxId: 'opportunity-convert-outbox',
        stageHistoryId: 'opportunity-initial-history',
      },
    });
    expect(converted.body.data.opportunity.stageKey).toBe('discovery');
    expect(store.getOpportunity({ actor: owner, opportunityId: 'opportunity-1' }).stageKey).toBe('discovery');

    const updated = store.updateOpportunity({
      actor: owner, opportunityId: 'opportunity-1', expectedVersion: 1,
      changes: { amountMinor: 125000, currency: 'USD', expectedCloseDate: '2027-03-31' },
      idempotency: meta(ownerId,'agency_owner','opportunity-update-001','/opportunities/opportunity-1','c'.repeat(64)),
      auditId: 'opportunity-update-audit',
    });
    expect(updated.body.data.opportunity).toMatchObject({ amountMinor: 125000, currency: 'USD', expectedCloseDate: '2027-03-31', version: 2 });

    const won = store.transitionOpportunity({
      actor: owner, opportunityId: 'opportunity-1', expectedVersion: 2, toStage: 'won',
      reason: 'Agency Owner approved the commercial outcome.',
      idempotency: meta(ownerId,'agency_owner','opportunity-won-001','/opportunities/opportunity-1/transitions','d'.repeat(64)),
      historyId: 'opportunity-won-history', auditId: 'opportunity-won-audit',
    });
    expect(won.body.data).toMatchObject({ fromStage: 'discovery', toStage: 'won', version: 3 });
    expect(rows('SELECT closed_reason FROM opportunities WHERE id = ?', ['opportunity-1'])).toEqual([
      { closed_reason: 'Agency Owner approved the commercial outcome.' },
    ]);

    const reopened = store.transitionOpportunity({
      actor: owner, opportunityId: 'opportunity-1', expectedVersion: 3, toStage: 'proposal',
      reason: 'New scope reopened the opportunity.',
      idempotency: meta(ownerId,'agency_owner','opportunity-reopen-001','/opportunities/opportunity-1/transitions','e'.repeat(64)),
      historyId: 'opportunity-reopen-history', auditId: 'opportunity-reopen-audit',
    });
    expect(reopened.body.data).toMatchObject({ fromStage: 'won', toStage: 'proposal', version: 4 });
    expect(rows('SELECT stage_key,closed_reason,version FROM opportunities WHERE id = ?', ['opportunity-1'])).toEqual([
      { stage_key: 'proposal', closed_reason: null, version: 4 },
    ]);
    expect(rows('SELECT from_stage,to_stage FROM opportunity_stage_history WHERE opportunity_id = ? ORDER BY occurred_at,id', ['opportunity-1'])).toHaveLength(3);
    expect(store.getOpportunity({ actor: owner, opportunityId: 'opportunity-1' }).history).toHaveLength(3);
  });

  it('requires Agency Owner confirmation for won and for reopening a closed opportunity', () => {
    const lead = store.createLead({
      actor: sales, payload: { companyName: 'Sales Opportunity', source: 'website' },
      idempotency: meta(salesId,'sales','sales-opportunity-lead-001','/leads'),
      ids: { leadId: 'sales-opportunity-lead-1', contactId: 'sales-opportunity-contact-1', leadContactId: 'sales-opportunity-link-1', auditId: 'sales-opportunity-lead-audit' },
    });
    const qualifying = store.transitionLead({
      actor: sales, leadId: lead.body.data.lead.id, expectedVersion: 1, toStatus: 'qualifying',
      reason: 'Qualification started.',
      idempotency: meta(salesId,'sales','sales-opportunity-lead-qualifying','/leads/sales-opportunity-lead-1/transitions','4'.repeat(64)),
      auditId: 'sales-opportunity-lead-qualifying-audit',
    });
    store.transitionLead({
      actor: sales, leadId: lead.body.data.lead.id, expectedVersion: qualifying.body.data.lead.version,
      toStatus: 'qualified', qualificationOutcome: 'Need and budget verified.',
      reason: 'Qualification completed.',
      idempotency: meta(salesId,'sales','sales-opportunity-lead-qualified','/leads/sales-opportunity-lead-1/transitions','5'.repeat(64)),
      auditId: 'sales-opportunity-lead-qualified-audit',
    });
    const converted = store.convertLead({
      actor: sales, leadId: lead.body.data.lead.id,
      payload: {
        client: { name: 'Sales Opportunity' }, websiteHost: null, createInitialOpportunity: true,
        opportunity: { name: 'Sales pipeline opportunity', amountMinor: null, currency: null, expectedCloseDate: null },
        reason: 'Sales conversion permission granted.',
      },
      idempotency: meta(salesId,'sales','sales-opportunity-convert-001','/leads/sales-opportunity-lead-1/convert','6'.repeat(64)),
      ids: {
        clientId: 'sales-opportunity-client-1', opportunityId: 'sales-opportunity-1',
        auditLeadAuditId: 'sales-opportunity-lead-convert-audit', auditClientAuditId: 'sales-opportunity-client-convert-audit',
        auditOpportunityAuditId: 'sales-opportunity-convert-audit', outboxId: 'sales-opportunity-convert-outbox',
        stageHistoryId: 'sales-opportunity-initial-history',
      },
    });
    expect(converted.body.data.opportunity.stageKey).toBe('discovery');
    expect(() => store.transitionOpportunity({
      actor: sales, opportunityId: 'sales-opportunity-1', expectedVersion: 1, toStage: 'won',
      reason: 'Sales cannot approve its own win.',
      idempotency: meta(salesId,'sales','sales-opportunity-won-001','/opportunities/sales-opportunity-1/transitions','1'.repeat(64)),
      historyId: 'sales-opportunity-won-history', auditId: 'sales-opportunity-won-audit',
    })).toThrow(/Only the Agency Owner/);
    const lost = store.transitionOpportunity({
      actor: sales, opportunityId: 'sales-opportunity-1', expectedVersion: 1, toStage: 'lost',
      reason: 'Prospect selected another provider.',
      idempotency: meta(salesId,'sales','sales-opportunity-lost-001','/opportunities/sales-opportunity-1/transitions','2'.repeat(64)),
      historyId: 'sales-opportunity-lost-history', auditId: 'sales-opportunity-lost-audit',
    });
    expect(lost.body.data.toStage).toBe('lost');
    expect(() => store.transitionOpportunity({
      actor: sales, opportunityId: 'sales-opportunity-1', expectedVersion: 2, toStage: 'discovery',
      reason: 'Sales cannot reopen a closed opportunity.',
      idempotency: meta(salesId,'sales','sales-opportunity-reopen-001','/opportunities/sales-opportunity-1/transitions','3'.repeat(64)),
      historyId: 'sales-opportunity-reopen-history', auditId: 'sales-opportunity-reopen-audit',
    })).toThrow(/Only the Agency Owner may reopen/);
  });
  it('creates a standalone opportunity from a qualified visible Lead with idempotent replay and audit history', () => {
    const lead = store.createLead({
      actor: owner, payload: { companyName: 'Standalone Opportunity Studio', source: 'referral' },
      idempotency: meta(ownerId,'agency_owner','standalone-opportunity-lead-001','/leads'),
      ids: { leadId: 'standalone-opportunity-lead', contactId: 'standalone-opportunity-contact', leadContactId: 'standalone-opportunity-link', auditId: 'standalone-opportunity-lead-audit' },
    });
    const qualifying = store.transitionLead({
      actor: owner, leadId: lead.body.data.lead.id, expectedVersion: 1, toStatus: 'qualifying',
      reason: 'Qualification started.',
      idempotency: meta(ownerId,'agency_owner','standalone-opportunity-qualifying','/leads/standalone-opportunity-lead/transitions','f'.repeat(64)),
      auditId: 'standalone-opportunity-qualifying-audit',
    });
    store.transitionLead({
      actor: owner, leadId: lead.body.data.lead.id, expectedVersion: qualifying.body.data.lead.version,
      toStatus: 'qualified', qualificationOutcome: 'Need, fit and budget confirmed.',
      reason: 'Lead is qualified.',
      idempotency: meta(ownerId,'agency_owner','standalone-opportunity-qualified','/leads/standalone-opportunity-lead/transitions','e'.repeat(64)),
      auditId: 'standalone-opportunity-qualified-audit',
    });
    const idempotency = meta(ownerId,'agency_owner','standalone-opportunity-create-001','/opportunities','9'.repeat(64));
    const payload = {
      leadId: lead.body.data.lead.id, name: 'Standalone SEO engagement',
      stageKey: 'qualification', amountMinor: 250000, currency: 'USD',
      expectedCloseDate: '2027-04-30', reason: 'Opportunity opened after qualification.',
    };
    const created = store.createOpportunity({
      actor: owner, payload, idempotency,
      ids: { opportunityId: 'standalone-opportunity-1', historyId: 'standalone-opportunity-history', auditId: 'standalone-opportunity-audit' },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.opportunity).toMatchObject({
      id: 'standalone-opportunity-1', leadId: lead.body.data.lead.id,
      stageKey: 'qualification', amountMinor: 250000, currency: 'USD', version: 1,
    });
    const replay = store.createOpportunity({
      actor: owner, payload, idempotency,
      ids: { opportunityId: 'must-not-be-created', historyId: 'must-not-be-created-history', auditId: 'must-not-be-created-audit' },
    });
    expect(replay.replayed).toBe(true);
    expect(replay.body.data.opportunity.id).toBe('standalone-opportunity-1');
    expect(store.getOpportunity({ actor: owner, opportunityId: 'standalone-opportunity-1' }).history).toHaveLength(1);
    expect(rows("SELECT action FROM audit_events WHERE entity_id = 'standalone-opportunity-1'")).toEqual([
      { action: 'opportunity.created' },
    ]);
  });

});
