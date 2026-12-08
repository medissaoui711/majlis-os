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
let auditCounter = 0;

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  seedMember(ownerId, 'owner@example.test', 'agency_owner');
  seedMember(salesId, 'sales@example.test', 'sales');
  run(`INSERT INTO clients (id,workspace_id,name,normalized_name,created_by_user_id,created_at,updated_at)
    VALUES (?,?, 'Grant Client','grant client',?,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [clientId,workspaceId,ownerId]);
  store = createCrmStore(() => database, () => {});
  auditCounter = 0;
});

afterEach(() => database?.close());

describe('owner-managed CRM grants', () => {
  it('creates multi-scope client grants atomically and revokes one grant without deleting it', () => {
    const created = store.createClientAccessGrants({
      actor: owner, clientId, userId: salesId, scopes: ['client.read','contact.read'],
      startsAt: null, expiresAt: null, reason: 'Assigned client access.',
      idempotency: meta(ownerId,'agency_owner','client-grant-create-0001',`/clients/${clientId}/access-grants`),
      grantIds: ['client-grant-1','client-grant-2'], auditId: 'grant-audit-1',
    });
    expect(created.status).toBe(201);
    expect(created.body.data.grants).toHaveLength(2);
    expect(store.listClientAccessGrants({ actor: owner, clientId })).toHaveLength(2);

    expect(() => store.createClientAccessGrants({
      actor: owner, clientId, userId: salesId, scopes: ['client.read','activity.read'],
      startsAt: null, expiresAt: null, reason: 'Duplicate must roll back.',
      idempotency: meta(ownerId,'agency_owner','client-grant-create-0002',`/clients/${clientId}/access-grants`,'b'.repeat(64)),
      grantIds: ['client-grant-3','client-grant-4'], auditId: 'grant-audit-2',
    })).toThrow(/already active/);
    expect(rows('SELECT id FROM client_access_grants')).toHaveLength(2);

    const revoked = store.revokeClientAccessGrant({
      actor: owner, clientId, grantId: 'client-grant-1', reason: 'Access no longer required.',
      idempotency: meta(ownerId,'agency_owner','client-grant-revoke-0001',`/clients/${clientId}/access-grants/client-grant-1`,'c'.repeat(64)),
      auditId: 'grant-audit-3',
    });
    expect(revoked.body.data.grant.status).toBe('revoked');
    expect(rows('SELECT status,revoked_by_user_id FROM client_access_grants WHERE id = ?', ['client-grant-1'])).toEqual([
      { status: 'revoked', revoked_by_user_id: ownerId },
    ]);
    store.revokeClientAccessGrant({
      actor: owner, clientId, grantId: 'client-grant-1', reason: 'Repeated revoke.',
      idempotency: meta(ownerId,'agency_owner','client-grant-revoke-0002',`/clients/${clientId}/access-grants/client-grant-1`,'d'.repeat(64)),
      auditId: 'grant-audit-4',
    });
    expect(rows("SELECT id FROM audit_events WHERE action = 'client.access_grant_revoked'")).toHaveLength(1);
  });

  it('creates and revokes explicit workspace permissions for Sales/Operator members only', () => {
    const created = store.createWorkspacePermissionGrants({
      actor: owner, userId: salesId, permissions: ['lead.convert','lead.read.all'],
      expiresAt: null, reason: 'Temporary Sales authority.',
      idempotency: meta(ownerId,'agency_owner','workspace-grant-create-0001','/workspace/members/sales/permission-grants'),
      grantIds: ['workspace-grant-1','workspace-grant-2'], auditId: 'workspace-audit-1',
    });
    expect(created.body.data.grants).toHaveLength(2);
    expect(store.listWorkspacePermissions(workspaceId,salesId,'2026-01-02T00:00:00.000Z').sort()).toEqual(['lead.convert','lead.read.all']);

    store.revokeWorkspacePermissionGrant({
      actor: owner, userId: salesId, grantId: 'workspace-grant-1', reason: 'Conversion authority removed.',
      idempotency: meta(ownerId,'agency_owner','workspace-grant-revoke-0001','/workspace/members/sales/permission-grants/workspace-grant-1','e'.repeat(64)),
      auditId: 'workspace-audit-2',
    });
    expect(store.listWorkspacePermissions(workspaceId,salesId,'2026-01-02T00:00:00.000Z')).toEqual(['lead.read.all']);
    expect(rows('SELECT status FROM workspace_permission_grants WHERE id = ?', ['workspace-grant-1'])).toEqual([{ status: 'revoked' }]);
  });

  it('rejects self-grants and non-owner grant administration', () => {
    expect(() => store.createWorkspacePermissionGrants({
      actor: owner, userId: ownerId, permissions: ['lead.convert'], expiresAt: null, reason: 'No self grants.',
      idempotency: meta(ownerId,'agency_owner','workspace-grant-self-0001','/workspace/members/owner/permission-grants'),
      grantIds: ['self-grant'], auditId: 'self-audit',
    })).toThrow(/Self-grants/);
    expect(() => store.createWorkspacePermissionGrants({
      actor: { actorId: salesId, workspaceId, role: 'sales', permissions: [] }, userId: ownerId,
      permissions: ['lead.convert'], expiresAt: null, reason: 'No delegation.',
      idempotency: meta(salesId,'sales','workspace-grant-nonowner-0001','/workspace/members/owner/permission-grants'),
      grantIds: ['nonowner-grant'], auditId: 'nonowner-audit',
    })).toThrow(/Only the Agency Owner/);
  });
});
