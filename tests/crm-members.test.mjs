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
const owner = { actorId: ownerId, workspaceId, role: 'agency_owner' };
let database;
let store;

function rows(sql, values = []) {
  const statement = database.prepare(sql);
  try {
    statement.bind(values);
    const result = [];
    while (statement.step()) result.push(statement.getAsObject());
    return result;
  } finally { statement.free(); }
}

beforeEach(async () => {
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  database = new SQL.Database();
  database.run('PRAGMA foreign_keys = ON');
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/001-initial.sql'), 'utf8'));
  database.run(readFileSync(path.join(directory, '../server/storage/migrations/002-crm-foundation.sql'), 'utf8'));
  database.run(`INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
    VALUES (?, 'owner@example.test','owner@example.test','Agency Owner','scrypt$test','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [ownerId]);
  database.run(`INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
    VALUES (?,?,'agency_owner','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`, [workspaceId,ownerId]);
  store = createCrmStore(() => database, () => {});
});

afterEach(() => database?.close());

describe('owner-managed workspace member provisioning', () => {
  it('creates a non-owner member, normalizes email and records an audit event', () => {
    const result = store.createWorkspaceMember({
      actor: owner,
      payload: {
        email: '  Sales.User@Example.TEST ',
        displayName: 'Sales User',
        role: 'sales',
        passwordHash: 'scrypt$131072$8$1$salt$hash',
        reason: 'Sales team onboarding.',
      },
      ids: { userId: salesId, auditId: 'member-created-audit' },
      now: '2026-01-02T00:00:00.000Z',
    });

    expect(result.status).toBe(201);
    expect(result.body.data.member).toMatchObject({
      id: salesId, email: 'Sales.User@Example.TEST', displayName: 'Sales User', role: 'sales', status: 'active',
    });
    expect(rows('SELECT normalized_email FROM users WHERE id = ?', [salesId])).toEqual([
      { normalized_email: 'sales.user@example.test' },
    ]);
    expect(store.listWorkspaceMembers({ actor: owner })).toContainEqual({
      id: salesId, email: 'Sales.User@Example.TEST', displayName: 'Sales User', role: 'sales', status: 'active',
    });
    expect(rows('SELECT action,entity_type,entity_id FROM audit_events WHERE id = ?', ['member-created-audit'])).toEqual([
      { action: 'workspace.member_created', entity_type: 'workspace_membership', entity_id: salesId },
    ]);
  });

  it('rejects non-owner provisioning and prevents creating another Agency Owner', () => {
    expect(() => store.createWorkspaceMember({
      actor: { actorId: salesId, workspaceId, role: 'sales' },
      payload: { email: 'new@example.test', displayName: 'New User', role: 'sales', passwordHash: 'scrypt$hash' },
      ids: { userId: 'new-user-1', auditId: 'new-user-audit' },
      now: '2026-01-02T00:00:00.000Z',
    })).toThrow(/Only the Agency Owner/);

    expect(() => store.createWorkspaceMember({
      actor: owner,
      payload: { email: 'new-owner@example.test', displayName: 'New Owner', role: 'agency_owner', passwordHash: 'scrypt$hash' },
      ids: { userId: 'new-owner-1', auditId: 'new-owner-audit' },
      now: '2026-01-02T00:00:00.000Z',
    })).toThrow(/member details are invalid/);
  });

  it('supports the schema-defined Client Contributor role and rejects non-schema roles', () => {
    const result = store.createWorkspaceMember({
      actor: owner,
      payload: {
        email: 'client.contributor@example.test', displayName: 'Client Contributor',
        role: 'client_contributor', passwordHash: 'scrypt$hash',
      },
      ids: { userId: 'client-contributor-user', auditId: 'client-contributor-audit' },
      now: '2026-01-02T00:00:00.000Z',
    });
    expect(result.body.data.member.role).toBe('client_contributor');
    expect(() => store.createWorkspaceMember({
      actor: owner,
      payload: {
        email: 'chief@example.test', displayName: 'Chief of Staff',
        role: 'chief_of_staff', passwordHash: 'scrypt$hash',
      },
      ids: { userId: 'chief-user', auditId: 'chief-audit' },
      now: '2026-01-02T00:00:00.000Z',
    })).toThrow(/member details are invalid/);
  });

  it('rejects duplicate normalized email addresses without partial writes', () => {
    store.createWorkspaceMember({
      actor: owner,
      payload: { email: 'sales@example.test', displayName: 'Sales', role: 'sales', passwordHash: 'scrypt$hash' },
      ids: { userId: salesId, auditId: 'member-created-audit' },
      now: '2026-01-02T00:00:00.000Z',
    });
    expect(() => store.createWorkspaceMember({
      actor: owner,
      payload: { email: ' SALES@example.test ', displayName: 'Duplicate', role: 'agency_operator', passwordHash: 'scrypt$hash' },
      ids: { userId: 'duplicate-user', auditId: 'duplicate-audit' },
      now: '2026-01-02T00:00:00.000Z',
    })).toThrow(/already exists/);
    expect(rows('SELECT id FROM users WHERE normalized_email = ?', ['sales@example.test'])).toHaveLength(1);
    expect(rows('SELECT id FROM audit_events WHERE id = ?', ['duplicate-audit'])).toHaveLength(0);
  });
});
