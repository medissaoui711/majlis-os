import express from 'express';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCrmRouter } from '../server/crm/routes.mjs';
import { hashOpaqueToken } from '../server/security/auth.mjs';
import { createCrmStore } from '../server/storage/crm-store.mjs';

const require = createRequire(import.meta.url);
const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
const directory = path.dirname(fileURLToPath(import.meta.url));
const workspaceId = '00000000-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000010';
let database;
let store;
let server;
let base;
let sessionToken;
let csrfToken;

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  database.run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES ('${userId}','sales@example.test','sales@example.test','Sales User','hash','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
  database.run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES ('${workspaceId}','${userId}','sales','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
  const ownerId = '00000000-0000-4000-8000-000000000012';
  database.run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES ('${ownerId}','owner@example.test','owner@example.test','Owner','hash','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
  database.run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES ('${workspaceId}','${ownerId}','agency_owner','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`);
  database.run(`INSERT INTO workspace_permission_grants (id,workspace_id,subject_user_id,permission_key,granted_by_user_id,status,created_at,reason)
    VALUES ('grant-lead-convert','${workspaceId}','${userId}','lead.convert','${ownerId}','active','2026-01-01T00:00:00.000Z','API integration test grant')`);
  store = createCrmStore(() => database, () => {});
  sessionToken = 'session-token-for-crm-api-test-000000000000000000000000000000';
  csrfToken = 'csrf-token-for-crm-api-test-000000000000000000000000000000';
  store.createSession({
    id: 'session-1', userId, workspaceId, tokenHash: hashOpaqueToken(sessionToken),
    csrfTokenHash: hashOpaqueToken(csrfToken), securityGeneration: 0,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    auditId: 'session-audit-1',
  });
  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use('/api/crm', createCrmRouter({
    crmStore: store,
    securityAnchor: { read: () => ({ workspaceId, generation: 0 }) },
  }));
  server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  database?.close();
});

describe('CRM HTTP API', () => {
  it('authenticates, enforces CSRF and idempotency, and creates a server-owned lead', async () => {
    const cookie = `majlis_session_local=${sessionToken}; majlis_csrf_local=${csrfToken}`;
    const body = { companyName: 'HTTP Lead Studio', source: 'website', needSummary: 'Need an agency.' };

    const rejected = await fetch(`${base}/api/crm/leads`, {
      method: 'POST', headers: { Cookie: `majlis_session_local=${sessionToken}`, 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify(body),
    });
    expect(rejected.status).toBe(403);

    const headers = {
      Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
      'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-create-lead-0001',
    };
    const created = await fetch(`${base}/api/crm/leads`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect(created.status).toBe(201);
    const createdData = await created.json();
    expect(createdData.data.lead.ownerUserId).toBe(userId);

    const replay = await fetch(`${base}/api/crm/leads`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect(replay.status).toBe(201);
    expect((await replay.json()).data.lead.id).toBe(createdData.data.lead.id);

    const conflict = await fetch(`${base}/api/crm/leads`, {
      method: 'POST', headers, body: JSON.stringify({ ...body, companyName: 'Changed Body' }),
    });
    expect(conflict.status).toBe(409);

    const list = await fetch(`${base}/api/crm/leads`, { headers: { Cookie: cookie } });
    expect(list.status).toBe(200);
    expect((await list.json()).data.leads).toHaveLength(1);

    const activityResponse = await fetch(`${base}/api/crm/activities`, {
      method: 'POST', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-activity-create-0001',
      },
      body: JSON.stringify({
        parent: { type: 'lead', id: createdData.data.lead.id },
        type: 'note', summary: 'First qualification note.',
      }),
    });
    expect(activityResponse.status).toBe(201);
    const activityData = await activityResponse.json();
    const activityId = activityData.data.activity.id;

    const activityList = await fetch(`${base}/api/crm/activities`, { headers: { Cookie: cookie } });
    expect(activityList.status).toBe(200);
    expect((await activityList.json()).data.activities).toHaveLength(1);

    const activityUpdate = await fetch(`${base}/api/crm/activities/${activityId}`, {
      method: 'PATCH', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-activity-update-0001', 'If-Match': '"1"',
      },
      body: JSON.stringify({ type: 'call', summary: 'Qualification call logged.' }),
    });
    expect(activityUpdate.status).toBe(200);
    expect((await activityUpdate.json()).data.activity.version).toBe(2);

    const activityComplete = await fetch(`${base}/api/crm/activities/${activityId}/complete`, {
      method: 'POST', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-activity-complete-0001',
      },
      body: JSON.stringify({ completed: true, reason: 'Follow-up completed.' }),
    });
    expect(activityComplete.status).toBe(200);

    database.run("UPDATE leads SET status = 'qualified',qualification_outcome = 'Need and budget confirmed' WHERE id = ?", [createdData.data.lead.id]);
    const conversion = await fetch(`${base}/api/crm/leads/${createdData.data.lead.id}/convert`, {
      method: 'POST', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-lead-convert-0001',
      },
      body: JSON.stringify({
        client: { name: 'HTTP Lead Studio' }, createInitialOpportunity: true,
        opportunity: { name: 'HTTP digital marketing opportunity', stage: 'discovery' },
        reason: 'Qualified by the CRM integration test.',
      }),
    });
    expect(conversion.status).toBe(200);
    const conversionData = await conversion.json();
    const opportunityId = conversionData.data.opportunity.id;

    const opportunities = await fetch(`${base}/api/crm/opportunities`, { headers: { Cookie: cookie } });
    expect(opportunities.status).toBe(200);
    expect((await opportunities.json()).data.opportunities).toHaveLength(1);

    const opportunityUpdate = await fetch(`${base}/api/crm/opportunities/${opportunityId}`, {
      method: 'PATCH', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-opportunity-update-0001', 'If-Match': '"1"',
      },
      body: JSON.stringify({ amountMinor: 50000, currency: 'USD', expectedCloseDate: '2027-03-31' }),
    });
    expect(opportunityUpdate.status).toBe(200);

    const opportunityLost = await fetch(`${base}/api/crm/opportunities/${opportunityId}/transitions`, {
      method: 'POST', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-opportunity-lost-0001', 'If-Match': '"2"',
      },
      body: JSON.stringify({ toStage: 'lost', reason: 'Prospect chose another supplier.' }),
    });
    expect(opportunityLost.status).toBe(200);
    const reopenDenied = await fetch(`${base}/api/crm/opportunities/${opportunityId}/transitions`, {
      method: 'POST', headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-http-opportunity-reopen-0001', 'If-Match': '"3"',
      },
      body: JSON.stringify({ toStage: 'discovery', reason: 'Sales cannot reopen closed opportunities.' }),
    });
    expect(reopenDenied.status).toBe(403);
  });

  it('rejects caller-supplied actor or ownership fields', async () => {
    const response = await fetch(`${base}/api/crm/leads`, {
      method: 'POST',
      headers: {
        Cookie: `majlis_session_local=${sessionToken}; majlis_csrf_local=${csrfToken}`,
        'Content-Type': 'application/json', Origin: base, 'X-CSRF-Token': csrfToken,
        'Idempotency-Key': 'crm-http-invalid-payload-0001',
      },
      body: JSON.stringify({ companyName: 'Injected', source: 'website', ownerUserId: 'attacker' }),
    });
    expect(response.status).toBe(400);
  });
  it('creates a standalone opportunity from a qualified Lead and exposes actor-scoped audit events', async () => {
    const cookie = `majlis_session_local=${sessionToken}; majlis_csrf_local=${csrfToken}`;
    const leadResponse = await fetch(`${base}/api/crm/leads`, {
      method: 'POST',
      headers: {
        Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-opportunity-lead-create-001',
      },
      body: JSON.stringify({ companyName: 'Standalone API Opportunity', source: 'referral' }),
    });
    expect(leadResponse.status).toBe(201);
    const lead = (await leadResponse.json()).data.lead;
    database.run("UPDATE leads SET status = 'qualified',qualification_outcome = 'Need and budget confirmed' WHERE id = ?", [lead.id]);

    const headers = {
      Cookie: cookie, 'Content-Type': 'application/json', Origin: base,
      'X-CSRF-Token': csrfToken, 'Idempotency-Key': 'crm-opportunity-create-0001',
    };
    const body = {
      leadId: lead.id, name: 'Standalone API opportunity',
      stage: 'discovery', reason: 'Qualified lead needs a tracked opportunity.',
    };
    const created = await fetch(`${base}/api/crm/opportunities`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    expect(created.status).toBe(201);
    const opportunity = (await created.json()).data.opportunity;
    expect(opportunity).toMatchObject({ leadId: lead.id, stageKey: 'discovery', version: 1 });

    const replay = await fetch(`${base}/api/crm/opportunities`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    expect(replay.status).toBe(201);
    expect((await replay.json()).data.opportunity.id).toBe(opportunity.id);

    const audit = await fetch(`${base}/api/crm/audit-events?entityType=opportunity&entityId=${opportunity.id}`, {
      headers: { Cookie: cookie },
    });
    expect(audit.status).toBe(200);
    const events = (await audit.json()).data.events;
    expect(events.map((event) => event.action)).toContain('opportunity.created');
    expect(events[0].before).toBeNull();
    expect(events[0].after).toBeNull(); // Non-owner audit readers receive metadata only.
    const membershipAudit = await fetch(`${base}/api/crm/audit-events?entityType=workspace_membership`, { headers: { Cookie: cookie } });
    expect(membershipAudit.status).toBe(200);
  });

});
