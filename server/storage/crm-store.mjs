import { randomUUID } from 'node:crypto';
function queryOne(database, sql, parameters = []) {
  const statement = database.prepare(sql);
  try {
    if (parameters.length) statement.bind(parameters);
    return statement.step() ? statement.getAsObject() : null;
  } finally {
    statement.free();
  }
}

function queryAll(database, sql, parameters = []) {
  const statement = database.prepare(sql);
  try {
    if (parameters.length) statement.bind(parameters);
    const rows = [];
    while (statement.step()) rows.push(statement.getAsObject());
    return rows;
  } finally {
    statement.free();
  }
}

function withTransaction(getDatabase, persist, operation) {
  const database = getDatabase();
  database.run('BEGIN IMMEDIATE');
  let committed = false;
  try {
    const result = operation(database);
    database.run('COMMIT');
    committed = true;
    persist();
    return result;
  } catch (error) {
    if (!committed) database.run('ROLLBACK');
    throw error;
  }
}

function crmError(status, code, message, details = undefined) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.details = details;
  return error;
}

function mapLead(row) {
  return {
    id: row.id,
    companyName: row.company_name,
    source: row.source,
    status: row.status,
    ownerUserId: row.owner_user_id,
    needSummary: row.need_summary,
    nextFollowUpAt: row.next_follow_up_at,
    qualificationOutcome: row.qualification_outcome,
    disqualificationReason: row.disqualification_reason,
    convertedClientId: row.converted_client_id,
    convertedAt: row.converted_at,
    convertedByUserId: row.converted_by_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function idempotentMutation(getDatabase, persist, meta, operation) {
  if (typeof meta.key !== 'string' || meta.key.length < 16 || meta.key.length > 128
    || [...meta.key].some((character) => character.charCodeAt(0) < 33 || character.charCodeAt(0) > 126)) {
    throw crmError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A valid Idempotency-Key header is required.');
  }
  if (typeof meta.requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(meta.requestHash)) {
    throw crmError(400, 'INVALID_REQUEST_HASH', 'The canonical request hash is invalid.');
  }
  return withTransaction(getDatabase, persist, (database) => {
    const principal = queryOne(database, `
      SELECT wm.role,wm.status AS membership_status,u.status AS user_status,w.status AS workspace_status
      FROM workspace_memberships wm
      JOIN users u ON u.id = wm.user_id
      JOIN agency_workspaces w ON w.id = wm.workspace_id
      WHERE wm.workspace_id = ? AND wm.user_id = ?
    `, [meta.workspaceId, meta.actorId]);
    if (!principal || principal.membership_status !== 'active' || principal.user_status !== 'active'
      || principal.workspace_status !== 'active' || principal.role !== meta.role) {
      throw crmError(403, 'MEMBERSHIP_NOT_ACTIVE', 'The authenticated workspace membership is no longer active.');
    }
    database.run('DELETE FROM idempotency_records WHERE expires_at <= ?', [meta.now]);
    const existing = queryOne(database, `
      SELECT request_hash, operation_state, response_status, response_json
      FROM idempotency_records
      WHERE workspace_id = ? AND actor_user_id = ? AND http_method = ?
        AND normalized_route = ? AND key = ?
    `, [meta.workspaceId, meta.actorId, meta.method, meta.route, meta.key]);
    if (existing) {
      if (existing.request_hash !== meta.requestHash) {
        throw crmError(409, 'IDEMPOTENCY_CONFLICT', 'The Idempotency-Key was already used with a different request body.');
      }
      if (existing.operation_state !== 'completed' || !existing.response_json) {
        throw crmError(409, 'OPERATION_IN_PROGRESS', 'An operation with this Idempotency-Key is still in progress.');
      }
      const replayBody = JSON.parse(existing.response_json);
      if (typeof meta.reauthorizeReplay === 'function' && !meta.reauthorizeReplay(database, replayBody)) {
        throw crmError(404, 'RESOURCE_NOT_FOUND', 'The resource is no longer available to this actor.');
      }
      return { status: existing.response_status, body: replayBody, replayed: true };
    }

    const now = meta.now;
    const recordId = meta.id || randomUUID();
    database.run(`
      INSERT INTO idempotency_records (
        id,workspace_id,actor_user_id,http_method,normalized_route,key,request_hash,
        operation_state,created_at,expires_at
      ) VALUES (?,?,?,?,?,?,?,'pending',?,?)
    `, [
      recordId, meta.workspaceId, meta.actorId, meta.method, meta.route, meta.key,
      meta.requestHash, now, new Date(Date.parse(now) + 7 * 24 * 60 * 60 * 1000).toISOString(),
    ]);
    const result = operation(database);
    database.run(`
      UPDATE idempotency_records
      SET operation_state = 'completed', response_status = ?, response_json = ?
      WHERE id = ?
    `, [result.status, JSON.stringify(result.body), recordId]);
    return { ...result, replayed: false };
  });
}

function hasClientGrant(database, workspaceId, clientId, userId, scopes, at) {
  const placeholders = scopes.map(() => '?').join(',');
  return Boolean(queryOne(database, `
    SELECT 1 FROM client_access_grants
    WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
      AND status = 'active' AND scope_key IN (${placeholders})
      AND (starts_at IS NULL OR starts_at <= ?)
      AND (expires_at IS NULL OR expires_at > ?)
    LIMIT 1
  `, [workspaceId, clientId, userId, ...scopes, at, at]));
}

function hasCurrentClientContact(database, workspaceId, clientId, contactId) {
  return Boolean(queryOne(database, `
    SELECT 1 FROM client_contacts
    WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL
  `, [workspaceId, clientId, contactId]));
}

function insertAudit(database, event) {
  database.run(`
    INSERT INTO audit_events (
      id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,
      before_json,after_json,reason,correlation_id,occurred_at
    ) VALUES (?,?,?,'human',?,?,?,?,?,?,?,?)
  `, [
    event.id, event.workspaceId, event.actorId, event.action, event.entityType,
    event.entityId, event.before ? JSON.stringify(event.before) : null,
    event.after ? JSON.stringify(event.after) : null, event.reason || null,
    event.correlationId || null, event.at,
  ]);
}

export function createCrmStore(getDatabase, persist) {
  return Object.freeze({
    workspaceId() {
      const row = queryOne(getDatabase(), "SELECT id FROM agency_workspaces WHERE status = 'active' ORDER BY rowid LIMIT 1");
      if (!row) throw new Error('CRM workspace is not initialized.');
      return row.id;
    },

    findUserForLogin(normalizedEmail) {
      return queryOne(getDatabase(), `
        SELECT u.id AS user_id, u.email, u.normalized_email, u.display_name,
               u.password_hash, u.status AS user_status,
               wm.workspace_id, wm.role, wm.status AS membership_status,
               obs.security_generation_mirror, obs.pending_recovery_operation_id
        FROM users AS u
        INNER JOIN workspace_memberships AS wm ON wm.user_id = u.id
        INNER JOIN agency_workspaces AS w ON w.id = wm.workspace_id
        INNER JOIN owner_bootstrap_state AS obs ON obs.workspace_id = wm.workspace_id
        WHERE u.normalized_email = ?
        ORDER BY CASE WHEN wm.role = 'agency_owner' THEN 0 ELSE 1 END
        LIMIT 1
      `, [normalizedEmail]);
    },

    createWorkspaceMember({ actor, payload, ids, now }) {
      if (actor.role !== 'agency_owner') {
        throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may create workspace members.');
      }
      const allowedRoles = new Set(['chief_of_staff','sales','agency_operator','client_approver']);
      const email = typeof payload.email === 'string' ? payload.email.trim() : '';
      const normalizedEmail = email.normalize('NFKC').toLowerCase();
      const displayName = typeof payload.displayName === 'string' ? payload.displayName.trim() : '';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        || !displayName || displayName.length > 160
        || !allowedRoles.has(payload.role)
        || typeof payload.passwordHash !== 'string' || !payload.passwordHash.startsWith('scrypt
      if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may list workspace members.');
      return queryAll(getDatabase(), `
        SELECT u.id,u.email,u.display_name,wm.role,wm.status
        FROM workspace_memberships wm JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ?
        ORDER BY CASE wm.role WHEN 'agency_owner' THEN 0 WHEN 'chief_of_staff' THEN 1 WHEN 'sales' THEN 2 WHEN 'agency_operator' THEN 3 ELSE 4 END,
          u.display_name COLLATE NOCASE,u.email
      `, [actor.workspaceId]).map((row) => ({
        id: row.id, email: row.email, displayName: row.display_name, role: row.role, status: row.status,
      }));
    },

    listWorkspacePermissionGrants({ actor, userId }) {
      if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may inspect workspace permission grants.');
      const member = queryOne(getDatabase(), 'SELECT 1 FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?', [actor.workspaceId, userId]);
      if (!member) throw crmError(404, 'MEMBER_NOT_FOUND', 'Workspace member was not found.');
      return queryAll(getDatabase(), `
        SELECT id,permission_key,status,expires_at,reason,created_at,revoked_at,revoked_by_user_id
        FROM workspace_permission_grants WHERE workspace_id = ? AND subject_user_id = ?
        ORDER BY created_at DESC,id
      `, [actor.workspaceId, userId]).map((row) => ({
        id: row.id, userId, permission: row.permission_key, status: row.status,
        expiresAt: row.expires_at, reason: row.reason, createdAt: row.created_at,
        revokedAt: row.revoked_at, revokedByUserId: row.revoked_by_user_id,
      }));
    },

    listWorkspacePermissions(workspaceId, userId, now) {
      return queryAll(getDatabase(), `
        SELECT permission_key FROM workspace_permission_grants
        WHERE workspace_id = ? AND subject_user_id = ? AND status = 'active'
          AND (expires_at IS NULL OR expires_at > ?)
      `, [workspaceId, userId, now]).map((row) => row.permission_key);
    },

    getSessionByTokenHash(tokenHash) {
      return queryOne(getDatabase(), `
        SELECT s.id AS session_id, s.user_id, s.csrf_token_hash,
               s.security_generation, s.expires_at, s.revoked_at, s.last_seen_at,
               u.email, u.display_name, u.status AS user_status,
               wm.workspace_id, wm.role, wm.status AS membership_status,
               obs.security_generation_mirror, obs.pending_recovery_operation_id, w.status AS workspace_status
        FROM auth_sessions AS s
        INNER JOIN users AS u ON u.id = s.user_id
        INNER JOIN workspace_memberships AS wm ON wm.user_id = s.user_id
        INNER JOIN agency_workspaces AS w ON w.id = wm.workspace_id
        INNER JOIN owner_bootstrap_state AS obs ON obs.workspace_id = wm.workspace_id
        WHERE s.token_hash = ?
        ORDER BY CASE WHEN wm.role = 'agency_owner' THEN 0 ELSE 1 END
        LIMIT 1
      `, [tokenHash]);
    },

    createSession(session) {
      return withTransaction(getDatabase, persist, (database) => {
        database.run(`
          INSERT INTO auth_sessions (
            id,user_id,token_hash,csrf_token_hash,security_generation,
            created_at,expires_at,last_seen_at,version
          ) VALUES (?,?,?,?,?,?,?,?,1)
        `, [
          session.id, session.userId, session.tokenHash, session.csrfTokenHash,
          session.securityGeneration, session.createdAt, session.expiresAt, session.createdAt,
        ]);
        database.run(`
          INSERT INTO audit_events (
            id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,occurred_at
          ) VALUES (?,?,?,'human','auth.session_created','auth_session',?,?)
        `, [session.auditId, session.workspaceId, session.userId, session.id, session.createdAt]);
        return { id: session.id, expiresAt: session.expiresAt };
      });
    },

    touchSession(sessionId, at) {
      const database = getDatabase();
      database.run(`
        UPDATE auth_sessions SET last_seen_at = ?, version = version + 1
        WHERE id = ? AND revoked_at IS NULL
      `, [at, sessionId]);
    },

    revokeSession(tokenHash, at, auditId) {
      return withTransaction(getDatabase, persist, (database) => {
        const session = queryOne(database, 'SELECT id,user_id FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL', [tokenHash]);
        if (!session) return false;
        database.run('UPDATE auth_sessions SET revoked_at = ?, version = version + 1 WHERE id = ?', [at, session.id]);
        const membership = queryOne(database, 'SELECT workspace_id FROM workspace_memberships WHERE user_id = ? ORDER BY rowid LIMIT 1', [session.user_id]);
        if (membership) database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,occurred_at)
          VALUES (?,?,?,'human','auth.session_revoked','auth_session',?,?)
        `, [auditId, membership.workspace_id, session.user_id, session.id, at]);
        return true;
      });
    },

    recordAuthenticationFailure(workspaceId, at, auditId) {
      return withTransaction(getDatabase, persist, (database) => {
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_type,action,entity_type,occurred_at)
          VALUES (?,?,'system','auth.login_failed','authentication',?)
        `, [auditId, workspaceId, at]);
      });
    },

    listLeads({ workspaceId, actorId, role, permissions = [], status, limit = 25, afterCreatedAt, afterId }) {
      const visibleAll = role === 'agency_owner' || permissions.includes('lead.read.all');
      const clauses = ['workspace_id = ?'];
      const values = [workspaceId];
      if (!visibleAll) {
        if (!['sales','agency_operator'].includes(role)) return [];
        clauses.push('owner_user_id = ?');
        values.push(actorId);
      }
      if (status) {
        clauses.push('status = ?');
        values.push(status);
      }
      if (afterCreatedAt && afterId) {
        clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
        values.push(afterCreatedAt, afterCreatedAt, afterId);
      }
      values.push(Math.min(Math.max(Number(limit) || 25, 1), 100));
      return queryAll(getDatabase(), `
        SELECT * FROM leads WHERE ${clauses.join(' AND ')}
        ORDER BY created_at DESC, id DESC LIMIT ?
      `, values).map(mapLead);
    },

    getLead({ workspaceId, actorId, role, permissions = [], leadId }) {
      const visibleAll = role === 'agency_owner' || permissions.includes('lead.read.all');
      const clauses = ['workspace_id = ?', 'id = ?'];
      const values = [workspaceId, leadId];
      if (!visibleAll) {
        if (!['sales','agency_operator'].includes(role)) return null;
        clauses.push('owner_user_id = ?');
        values.push(actorId);
      }
      const row = queryOne(getDatabase(), `SELECT * FROM leads WHERE ${clauses.join(' AND ')}`, values);
      if (!row) return null;
      const contacts = queryAll(getDatabase(), `
        SELECT c.id,c.first_name,c.last_name,c.email,c.phone,c.job_title,
               lc.relationship_type,lc.is_primary
        FROM lead_contacts AS lc
        INNER JOIN contacts AS c ON c.workspace_id = lc.workspace_id AND c.id = lc.contact_id
        WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
        ORDER BY lc.is_primary DESC,c.last_name,c.first_name
      `, [workspaceId, leadId]).map((contact) => ({
        id: contact.id, firstName: contact.first_name, lastName: contact.last_name,
        email: contact.email, phone: contact.phone, jobTitle: contact.job_title,
        relationshipType: contact.relationship_type, isPrimary: Boolean(contact.is_primary),
      }));
      return { ...mapLead(row), contacts };
    },

    createLead({ actor, payload, idempotency, ids }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const normalizedCompanyName = payload.companyName.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const duplicateCandidates = queryAll(database, `
          SELECT id,'lead' AS type,company_name AS name,status
          FROM leads
          WHERE workspace_id = ? AND normalized_company_name = ? AND status <> 'disqualified'
          ORDER BY created_at DESC LIMIT 5
        `, [actor.workspaceId, normalizedCompanyName]);
        let contactId = null;
        if (payload.primaryContact?.email) {
          const normalizedEmail = payload.primaryContact.email.normalize('NFKC').trim().toLowerCase();
          const existingContact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND normalized_email = ?', [actor.workspaceId, normalizedEmail]);
          if (existingContact) {
            throw crmError(409, 'DUPLICATE_CONTACT', 'A contact with this email already exists in the workspace.', { contactId: existingContact.id });
          }
        }
        database.run(`
          INSERT INTO leads (
            id,workspace_id,company_name,normalized_company_name,source,status,owner_user_id,
            need_summary,next_follow_up_at,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,'new',?,?,?,?,?,?,1)
        `, [
          ids.leadId, actor.workspaceId, payload.companyName.trim(), normalizedCompanyName,
          payload.source, actor.actorId, payload.needSummary ?? null, payload.nextFollowUpAt ?? null,
          actor.actorId, idempotency.now, idempotency.now,
        ]);
        if (payload.primaryContact) {
          contactId = ids.contactId;
          const contact = payload.primaryContact;
          const normalizedEmail = contact.email ? contact.email.normalize('NFKC').trim().toLowerCase() : null;
          database.run(`
            INSERT INTO contacts (
              id,workspace_id,first_name,last_name,email,normalized_email,phone,normalized_phone,
              job_title,created_by_user_id,created_at,updated_at,version
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,1)
          `, [
            contactId, actor.workspaceId, contact.firstName.trim(), contact.lastName?.trim() || '',
            contact.email?.trim() || null, normalizedEmail, contact.phone?.trim() || null,
            null, contact.jobTitle?.trim() || null, actor.actorId, idempotency.now, idempotency.now,
          ]);
          database.run(`
            INSERT INTO lead_contacts (id,workspace_id,lead_id,contact_id,relationship_type,is_primary,created_at)
            VALUES (?,?,?,?, 'decision_maker',1,?)
          `, [ids.leadContactId, actor.workspaceId, ids.leadId, contactId, idempotency.now]);
        }
        const row = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.leadId]);
        const lead = mapLead(row);
        insertAudit(database, {
          id: ids.auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.created', entityType: 'lead', entityId: ids.leadId,
          after: lead, at: idempotency.now,
        });
        return { status: 201, body: { data: { lead, duplicateCandidates } } };
      });
    },

    updateLead({ actor, leadId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        if (lead.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The lead has changed since it was loaded.');
        if (lead.status === 'converted') throw crmError(409, 'LEAD_ALREADY_CONVERTED', 'A converted lead cannot be edited.');
        const companyName = changes.companyName ?? lead.company_name;
        const normalizedCompanyName = companyName.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const needSummary = Object.hasOwn(changes, 'needSummary') ? changes.needSummary : lead.need_summary;
        const nextFollowUpAt = Object.hasOwn(changes, 'nextFollowUpAt') ? changes.nextFollowUpAt : lead.next_follow_up_at;
        database.run(`
          UPDATE leads SET company_name = ?, normalized_company_name = ?, need_summary = ?,
            next_follow_up_at = ?, updated_at = ?, version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [companyName, normalizedCompanyName, needSummary, nextFollowUpAt, idempotency.now, actor.workspaceId, leadId, expectedVersion]);
        const updated = mapLead(queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]));
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.updated', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: updated, at: idempotency.now,
        });
        return { status: 200, body: { data: { lead: updated } } };
      });
    },

    transitionLead({ actor, leadId, expectedVersion, toStatus, reason, qualificationOutcome, disqualificationReason, nextFollowUpAt, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        if (lead.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The lead has changed since it was loaded.');
        const transitions = {
          new: ['qualifying','nurture','disqualified'],
          qualifying: ['qualified','nurture','disqualified'],
          qualified: ['nurture'],
          nurture: ['qualifying'],
          disqualified: [],
          converted: [],
        };
        if (!transitions[lead.status]?.includes(toStatus)) throw crmError(409, 'INVALID_LEAD_TRANSITION', 'This lead status transition is not allowed.');
        if (toStatus === 'qualified') {
          if (!qualificationOutcome?.trim()) throw crmError(422, 'QUALIFICATION_OUTCOME_REQUIRED', 'Qualification outcome is required.');
          const contactable = queryOne(database, `
            SELECT 1 FROM lead_contacts lc JOIN contacts c
              ON c.workspace_id = lc.workspace_id AND c.id = lc.contact_id
            WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
              AND (c.email IS NOT NULL OR c.phone IS NOT NULL) LIMIT 1
          `, [actor.workspaceId, leadId]);
          if (!contactable && !reason?.trim()) throw crmError(422, 'CONTACTABILITY_EXCEPTION_REQUIRED', 'A reason is required when qualifying a lead without a contactable contact.');
        }
        if (toStatus === 'disqualified' && !disqualificationReason?.trim()) throw crmError(422, 'DISQUALIFICATION_REASON_REQUIRED', 'A disqualification reason is required.');
        if (toStatus === 'nurture' && !nextFollowUpAt && !reason?.trim()) throw crmError(422, 'NURTURE_FOLLOW_UP_REQUIRED', 'A follow-up date or explicit no-follow-up reason is required.');
        database.run(`
          UPDATE leads SET status = ?, qualification_outcome = ?, disqualification_reason = ?,
            next_follow_up_at = ?, updated_at = ?, version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [
          toStatus,
          toStatus === 'qualified' ? qualificationOutcome.trim() : lead.qualification_outcome,
          toStatus === 'disqualified' ? disqualificationReason.trim() : lead.disqualification_reason,
          toStatus === 'nurture' ? (nextFollowUpAt ?? null) : lead.next_follow_up_at,
          idempotency.now, actor.workspaceId, leadId, expectedVersion,
        ]);
        const updated = mapLead(queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]));
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.status_changed', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: updated, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { lead: updated } } };
      });
    },

    convertLead({ actor, leadId, payload, idempotency, ids }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        const leadReadAll = actor.role === 'agency_owner' ? true : Boolean(queryOne(database, `
          SELECT 1 FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.read.all'
            AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, actor.actorId, idempotency.now]));
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId && !leadReadAll)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        const conversionGrant = actor.role === 'agency_owner' ? true : Boolean(queryOne(database, `
          SELECT 1 FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.convert'
            AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, actor.actorId, idempotency.now]));
        const canConvert = actor.role === 'agency_owner'
          || (['sales','agency_operator'].includes(actor.role) && conversionGrant);
        if (!canConvert) throw crmError(403, 'LEAD_CONVERSION_FORBIDDEN', 'The actor does not have lead.convert permission.');
        if (lead.status !== 'qualified') throw crmError(422, 'LEAD_NOT_QUALIFIED', 'Only a qualified lead can be converted.');
        const normalizedName = payload.client.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const clientCandidates = queryAll(database, `
          SELECT id,name,website_host FROM clients
          WHERE workspace_id = ? AND normalized_name = ? AND status = 'active'
          ORDER BY created_at DESC LIMIT 10
        `, [actor.workspaceId, normalizedName]);
        let client;
        if (payload.matchExistingClientId) {
          if (actor.role !== 'agency_owner') throw crmError(403, 'EXISTING_CLIENT_MATCH_OWNER_ONLY', 'Only the Agency Owner may confirm an existing-client match.');
          client = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ? AND status = \'active\'', [actor.workspaceId, payload.matchExistingClientId]);
          if (!client || !clientCandidates.some((candidate) => candidate.id === client.id)) {
            throw crmError(409, 'CLIENT_MATCH_NOT_VERIFIED', 'The selected client is not a verified duplicate candidate.');
          }
        } else {
          if (clientCandidates.length) throw crmError(409, 'DUPLICATE_CLIENT_REVIEW_REQUIRED', 'An existing client candidate must be reviewed before conversion.', { candidates: clientCandidates });
          database.run(`
            INSERT INTO clients (id,workspace_id,name,normalized_name,website_host,status,created_by_user_id,created_at,updated_at,version)
            VALUES (?,?,?,?,?,'active',?,?,?,1)
          `, [ids.clientId, actor.workspaceId, payload.client.name.trim(), normalizedName, payload.websiteHost ?? null, actor.actorId, idempotency.now, idempotency.now]);
          client = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.clientId]);
        }

        const leadContacts = queryAll(database, `
          SELECT lc.contact_id,lc.is_primary FROM lead_contacts lc
          WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
          ORDER BY lc.is_primary DESC
        `, [actor.workspaceId, leadId]);
        let hasPrimary = Boolean(queryOne(database, 'SELECT 1 FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND valid_to IS NULL AND is_primary = 1', [actor.workspaceId, client.id]));
        for (const link of leadContacts) {
          const existing = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, client.id, link.contact_id]);
          if (existing) continue;
          const primary = Boolean(link.is_primary) && !hasPrimary;
          if (primary) hasPrimary = true;
          database.run(`
            INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,created_at)
            VALUES (?,?,?,?,?,?,?)
          `, [randomUUID(), actor.workspaceId, client.id, link.contact_id, primary ? 1 : 0, idempotency.now, idempotency.now]);
        }

        database.run(`
          UPDATE leads SET status = 'converted',converted_client_id = ?,converted_at = ?,
            converted_by_user_id = ?,updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND status = 'qualified'
        `, [client.id, idempotency.now, actor.actorId, idempotency.now, actor.workspaceId, leadId]);

        let opportunity = null;
        if (payload.createInitialOpportunity) {
          database.run(`
            INSERT INTO opportunities (
              id,workspace_id,lead_id,client_id,name,stage_key,amount_minor,currency,
              expected_close_date,owner_user_id,created_by_user_id,created_at,updated_at,version
            ) VALUES (?,?,NULL,?,?,'discovery',?,?,?,?,?,?,?,1)
          `, [
            ids.opportunityId, actor.workspaceId, client.id, payload.opportunity.name.trim(),
            payload.opportunity.amountMinor ?? null, payload.opportunity.currency ?? null,
            payload.opportunity.expectedCloseDate ?? null, actor.actorId, actor.actorId,
            idempotency.now, idempotency.now,
          ]);
          database.run(`
            INSERT INTO opportunity_stage_history (id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at)
            VALUES (?,?,?,NULL,'discovery',?,?,?)
          `, [ids.stageHistoryId, actor.workspaceId, ids.opportunityId, actor.actorId, payload.reason.trim(), idempotency.now]);
          opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.opportunityId]);
        }

        const convertedLead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        const mappedLead = mapLead(convertedLead);
        const mappedClient = {
          id: client.id, name: client.name, websiteHost: client.website_host,
          status: client.status, createdAt: client.created_at,
        };
        insertAudit(database, {
          id: ids.auditLeadAuditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.converted', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: mappedLead, reason: payload.reason, at: idempotency.now,
        });
        if (!payload.matchExistingClientId) insertAudit(database, {
          id: ids.auditClientAuditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.created_from_lead', entityType: 'client', entityId: client.id,
          after: mappedClient, reason: payload.reason, at: idempotency.now,
        });
        if (opportunity) insertAudit(database, {
          id: ids.auditOpportunityAuditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.created', entityType: 'opportunity', entityId: opportunity.id,
          after: { id: opportunity.id, name: opportunity.name, stage: opportunity.stage_key },
          reason: payload.reason, at: idempotency.now,
        });
        database.run(`
          INSERT INTO outbox_events (id,workspace_id,event_type,aggregate_type,aggregate_id,payload_json,created_at)
          VALUES (?,?, 'lead.converted','lead',?,?,?)
        `, [ids.outboxId, actor.workspaceId, leadId, JSON.stringify({ leadId, clientId: client.id, opportunityId: opportunity?.id ?? null }), idempotency.now]);
        return {
          status: 200,
          body: { data: { lead: mappedLead, client: mappedClient, opportunity: opportunity ? {
            id: opportunity.id, name: opportunity.name, stageKey: opportunity.stage_key,
            amountMinor: opportunity.amount_minor, currency: opportunity.currency,
            expectedCloseDate: opportunity.expected_close_date,
          } : null } },
        };
      });
    },

    duplicateCheckLead({ actor, leadId }) {
      const lead = queryOne(getDatabase(), 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
      if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId && !actor.permissions.includes('lead.read.all'))) {
        throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
      }
      const normalizedName = lead.normalized_company_name;
      const clients = queryAll(getDatabase(), `
        SELECT id,name,status,website_host FROM clients
        WHERE workspace_id = ? AND normalized_name = ? AND status = 'active'
        ORDER BY created_at DESC LIMIT 10
      `, [actor.workspaceId, normalizedName]);
      const linkedContacts = queryAll(getDatabase(), `
        SELECT c.id,c.first_name,c.last_name,c.normalized_email,c.normalized_phone
        FROM lead_contacts lc JOIN contacts c
          ON c.workspace_id = lc.workspace_id AND c.id = lc.contact_id
        WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
      `, [actor.workspaceId, leadId]);
      const contactMatches = [];
      for (const contact of linkedContacts) {
        if (contact.normalized_email) {
          const matches = queryAll(getDatabase(), `
            SELECT id,first_name,last_name,email FROM contacts
            WHERE workspace_id = ? AND normalized_email = ? AND id <> ? LIMIT 5
          `, [actor.workspaceId, contact.normalized_email, contact.id]);
          contactMatches.push(...matches.map((match) => ({ type: 'contact_email', contactId: match.id, name: [match.first_name,match.last_name].filter(Boolean).join(' '), email: match.email })));
        }
        if (contact.normalized_phone) {
          const matches = queryAll(getDatabase(), `
            SELECT id,first_name,last_name,phone FROM contacts
            WHERE workspace_id = ? AND normalized_phone = ? AND id <> ? LIMIT 5
          `, [actor.workspaceId, contact.normalized_phone, contact.id]);
          contactMatches.push(...matches.map((match) => ({ type: 'contact_phone', contactId: match.id, name: [match.first_name,match.last_name].filter(Boolean).join(' '), phone: match.phone })));
        }
      }
      return { leadId, clientCandidates: clients, contactCandidates: contactMatches };
    },

    linkLeadContact({ actor, leadId, contactId, relationshipType, isPrimary, idempotency, auditId, relationshipId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        const contact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND id = ?', [actor.workspaceId, contactId]);
        if (!contact) throw crmError(404, 'CONTACT_NOT_FOUND', 'Contact was not found.');
        const existing = queryOne(database, 'SELECT id FROM lead_contacts WHERE workspace_id = ? AND lead_id = ? AND contact_id = ? AND ended_at IS NULL', [actor.workspaceId, leadId, contactId]);
        if (existing) throw crmError(409, 'LEAD_CONTACT_ALREADY_LINKED', 'This contact is already linked to the lead.');
        if (isPrimary) database.run('UPDATE lead_contacts SET is_primary = 0, version = version + 1 WHERE workspace_id = ? AND lead_id = ? AND ended_at IS NULL', [actor.workspaceId, leadId]);
        database.run(`
          INSERT INTO lead_contacts (id,workspace_id,lead_id,contact_id,relationship_type,is_primary,created_at)
          VALUES (?,?,?,?,?,?,?)
        `, [relationshipId, actor.workspaceId, leadId, contactId, relationshipType, isPrimary ? 1 : 0, idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.contact_linked', entityType: 'lead', entityId: leadId,
          after: { contactId, relationshipType, isPrimary: Boolean(isPrimary) }, at: idempotency.now,
        });
        return { status: 201, body: { data: { relationshipId, leadId, contactId, relationshipType, isPrimary: Boolean(isPrimary) } } };
      });
    },

    unlinkLeadContact({ actor, leadId, contactId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        const link = queryOne(database, 'SELECT * FROM lead_contacts WHERE workspace_id = ? AND lead_id = ? AND contact_id = ? AND ended_at IS NULL', [actor.workspaceId, leadId, contactId]);
        if (!link) throw crmError(404, 'LEAD_CONTACT_NOT_FOUND', 'The active lead/contact relationship was not found.');
        database.run(`
          UPDATE lead_contacts SET ended_at = ?,ended_by_user_id = ?,is_primary = 0,version = version + 1
          WHERE id = ? AND ended_at IS NULL
        `, [idempotency.now, actor.actorId, link.id]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.contact_unlinked', entityType: 'lead', entityId: leadId,
          before: { contactId, relationshipType: link.relationship_type, isPrimary: Boolean(link.is_primary) },
          reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { leadId, contactId, endedAt: idempotency.now } } };
      });
    },

    assignLead({ actor, leadId, assigneeUserId, reason, expectedVersion, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may reassign leads.');
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        if (lead.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The lead has changed since it was loaded.');
        const assignee = queryOne(database, `
          SELECT user_id FROM workspace_memberships
          WHERE workspace_id = ? AND user_id = ? AND status = 'active'
            AND role IN ('sales','agency_operator')
        `, [actor.workspaceId, assigneeUserId]);
        if (!assignee) throw crmError(404, 'ASSIGNEE_NOT_FOUND', 'The assignee is not an active Sales or Operator member.');
        database.run('UPDATE leads SET owner_user_id = ?, updated_at = ?, version = version + 1 WHERE workspace_id = ? AND id = ?', [
          assigneeUserId, idempotency.now, actor.workspaceId, leadId,
        ]);
        const updated = mapLead(queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]));
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.assigned', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: updated, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { lead: updated } } };
      });
    },

    listAuditEvents({ actor, entityType, entityId, limit = 100 }) {
      if (!['agency_owner','sales','agency_operator'].includes(actor.role)) {
        throw crmError(403, 'AUDIT_ACCESS_FORBIDDEN', 'This membership cannot inspect workspace audit events.');
      }
      const clauses = ['workspace_id = ?'];
      const values = [actor.workspaceId];
      if (actor.role !== 'agency_owner') {
        clauses.push('actor_user_id = ?');
        values.push(actor.actorId);
      }
      if (entityType) { clauses.push('entity_type = ?'); values.push(entityType); }
      if (entityId) { clauses.push('entity_id = ?'); values.push(entityId); }
      values.push(Math.min(Math.max(Number(limit) || 100, 1), 100));
      return queryAll(getDatabase(), `
        SELECT id,actor_user_id,actor_type,action,entity_type,entity_id,
          before_json,after_json,reason,correlation_id,occurred_at
        FROM audit_events
        WHERE ${clauses.join(' AND ')}
        ORDER BY occurred_at DESC,id DESC LIMIT ?
      `, values).map((row) => ({
        id: row.id, actorUserId: row.actor_user_id, actorType: row.actor_type,
        action: row.action, entityType: row.entity_type, entityId: row.entity_id,
        before: actor.role === 'agency_owner' && row.before_json ? JSON.parse(row.before_json) : null,
        after: actor.role === 'agency_owner' && row.after_json ? JSON.parse(row.after_json) : null,
        reason: row.reason, correlationId: row.correlation_id, occurredAt: row.occurred_at,
      }));
    },

    createOpportunity({ actor, payload, idempotency, ids }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (!['agency_owner','sales','agency_operator'].includes(actor.role)) {
          throw crmError(403, 'OPPORTUNITY_CREATE_FORBIDDEN', 'This membership cannot create opportunities.');
        }
        const hasLead = typeof payload.leadId === 'string';
        const hasClient = typeof payload.clientId === 'string';
        if (hasLead === hasClient) throw crmError(400, 'INVALID_OPPORTUNITY_PARENT', 'Exactly one Lead or Client parent is required.');
        if (!['qualification','discovery'].includes(payload.stageKey)) {
          throw crmError(400, 'INVALID_INITIAL_STAGE', 'An opportunity must start in qualification or discovery.');
        }
        if ((payload.amountMinor === null) !== (payload.currency === null)) {
          throw crmError(422, 'INVALID_AMOUNT_CURRENCY', 'Amount and currency must be supplied or cleared together.');
        }
        let lead = null;
        let client = null;
        if (hasLead) {
          lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, payload.leadId]);
          const leadReadAll = actor.role === 'agency_owner' || Boolean(queryOne(database, `
            SELECT 1 FROM workspace_permission_grants
            WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.read.all'
              AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
          `, [actor.workspaceId, actor.actorId, idempotency.now]));
          if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId && !leadReadAll)) {
            throw crmError(404, 'LEAD_NOT_FOUND', 'The Lead was not found.');
          }
          if (lead.status !== 'qualified') {
            throw crmError(422, 'LEAD_NOT_QUALIFIED', 'An opportunity can be created only from a qualified Lead.');
          }
        } else {
          client = queryOne(database, `
            SELECT * FROM clients WHERE workspace_id = ? AND id = ? AND status = 'active'
          `, [actor.workspaceId, payload.clientId]);
          if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'The Client was not found.');
          if (actor.role !== 'agency_owner') {
            throw crmError(403, 'CLIENT_OPPORTUNITY_CREATE_OWNER_ONLY', 'Only the Agency Owner may create an opportunity directly for an existing Client.');
          }
        }

        database.run(`
          INSERT INTO opportunities (
            id,workspace_id,lead_id,client_id,name,stage_key,amount_minor,currency,
            expected_close_date,owner_user_id,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)
        `, [
          ids.opportunityId, actor.workspaceId, payload.leadId ?? null, payload.clientId ?? null,
          payload.name.trim(), payload.stageKey, payload.amountMinor, payload.currency,
          payload.expectedCloseDate, actor.actorId, actor.actorId, idempotency.now, idempotency.now,
        ]);
        database.run(`
          INSERT INTO opportunity_stage_history (
            id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at
          ) VALUES (?,?,?,NULL,?,?,?,?)
        `, [ids.historyId, actor.workspaceId, ids.opportunityId, payload.stageKey, actor.actorId, payload.reason.trim(), idempotency.now]);
        const created = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.opportunityId]);
        const mapped = {
          id: created.id, leadId: created.lead_id, clientId: created.client_id,
          name: created.name, stageKey: created.stage_key, amountMinor: created.amount_minor,
          currency: created.currency, expectedCloseDate: created.expected_close_date,
          ownerUserId: created.owner_user_id, createdAt: created.created_at,
          updatedAt: created.updated_at, version: created.version,
        };
        insertAudit(database, {
          id: ids.auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.created', entityType: 'opportunity', entityId: ids.opportunityId,
          after: mapped, reason: payload.reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { opportunity: mapped } } };
      });
    },

    createOpportunityFromLead({ actor, leadId, name, reason, idempotency, opportunityId, historyId, auditId, outboxId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        if (lead.status !== 'qualified') throw crmError(409, 'LEAD_NOT_QUALIFIED', 'Only a qualified Lead can create an Opportunity.');
        if (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        database.run(`
          INSERT INTO opportunities (
            id,workspace_id,lead_id,client_id,name,stage_key,amount_minor,currency,
            expected_close_date,owner_user_id,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,NULL,?,'discovery',NULL,NULL,NULL,?,?,?,?,1)
        `, [opportunityId, actor.workspaceId, leadId, name.trim(), actor.actorId, actor.actorId, idempotency.now, idempotency.now]);
        database.run(`
          INSERT INTO opportunity_stage_history (id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at)
          VALUES (?,?,?,NULL,'discovery',?,?,?)
        `, [historyId, actor.workspaceId, opportunityId, actor.actorId, reason.trim(), idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.created', entityType: 'opportunity', entityId: opportunityId,
          after: { id: opportunityId, leadId, name: name.trim(), stageKey: 'discovery' },
          reason, at: idempotency.now,
        });
        database.run(`
          INSERT INTO outbox_events (id,workspace_id,event_type,aggregate_type,aggregate_id,payload_json,created_at)
          VALUES (?,?, 'opportunity.created','opportunity',?,?,?)
        `, [outboxId, actor.workspaceId, opportunityId, JSON.stringify({ opportunityId, leadId }), idempotency.now]);
        return { status: 201, body: { data: { opportunity: {
          id: opportunityId, leadId, clientId: null, name: name.trim(), stageKey: 'discovery',
          amountMinor: null, currency: null, expectedCloseDate: null,
          ownerUserId: actor.actorId, createdAt: idempotency.now, updatedAt: idempotency.now, version: 1,
        } } } };
      });
    },

    listOpportunities({ actor, clientId, stageKey, limit = 100 }) {
      const clauses = ['o.workspace_id = ?'];
      const values = [actor.workspaceId];
      if (clientId) { clauses.push('o.client_id = ?'); values.push(clientId); }
      if (stageKey) { clauses.push('o.stage_key = ?'); values.push(stageKey); }
      if (actor.role !== 'agency_owner') {
        const now = new Date().toISOString();
        clauses.push(`(
          o.owner_user_id = ?
          OR EXISTS (SELECT 1 FROM client_access_grants g WHERE g.workspace_id = o.workspace_id
            AND g.client_id = o.client_id AND g.subject_user_id = ? AND g.scope_key = 'opportunity.read'
            AND g.status = 'active' AND (g.starts_at IS NULL OR g.starts_at <= ?)
            AND (g.expires_at IS NULL OR g.expires_at > ?))
        )`);
        values.push(actor.actorId, actor.actorId, now, now);
      }
      values.push(Math.min(Math.max(Number(limit) || 100, 1), 100));
      return queryAll(getDatabase(), `
        SELECT o.*,c.name AS client_name,l.company_name AS lead_company_name
        FROM opportunities o
        LEFT JOIN clients c ON c.workspace_id = o.workspace_id AND c.id = o.client_id
        LEFT JOIN leads l ON l.workspace_id = o.workspace_id AND l.id = o.lead_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY CASE o.stage_key WHEN 'qualification' THEN 10 WHEN 'discovery' THEN 20 WHEN 'proposal' THEN 30 WHEN 'negotiation' THEN 40 WHEN 'won' THEN 50 ELSE 60 END,
          o.updated_at DESC,o.id DESC LIMIT ?
      `, values).map((row) => ({
        id: row.id, leadId: row.lead_id, clientId: row.client_id,
        clientName: row.client_name, leadCompanyName: row.lead_company_name,
        name: row.name, stageKey: row.stage_key, amountMinor: row.amount_minor,
        currency: row.currency, expectedCloseDate: row.expected_close_date,
        ownerUserId: row.owner_user_id, closedReason: row.closed_reason,
        createdAt: row.created_at, updatedAt: row.updated_at, version: row.version,
      }));
    },

    getOpportunity({ actor, opportunityId }) {
      const opportunity = queryOne(getDatabase(), `
        SELECT o.*,c.name AS client_name,l.company_name AS lead_company_name
        FROM opportunities o
        LEFT JOIN clients c ON c.workspace_id = o.workspace_id AND c.id = o.client_id
        LEFT JOIN leads l ON l.workspace_id = o.workspace_id AND l.id = o.lead_id
        WHERE o.workspace_id = ? AND o.id = ?
      `, [actor.workspaceId, opportunityId]);
      if (!opportunity) return null;
      if (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId
        && !(opportunity.client_id && hasClientGrant(getDatabase(), actor.workspaceId, opportunity.client_id, actor.actorId, ['opportunity.read'], new Date().toISOString()))) return null;
      const history = queryAll(getDatabase(), `
        SELECT id,from_stage,to_stage,actor_user_id,reason,occurred_at
        FROM opportunity_stage_history WHERE workspace_id = ? AND opportunity_id = ?
        ORDER BY occurred_at,id
      `, [actor.workspaceId, opportunityId]).map((row) => ({
        id: row.id, fromStage: row.from_stage, toStage: row.to_stage,
        actorUserId: row.actor_user_id, reason: row.reason, occurredAt: row.occurred_at,
      }));
      return {
        id: opportunity.id, leadId: opportunity.lead_id, clientId: opportunity.client_id,
        clientName: opportunity.client_name, leadCompanyName: opportunity.lead_company_name,
        name: opportunity.name, stageKey: opportunity.stage_key, amountMinor: opportunity.amount_minor,
        currency: opportunity.currency, expectedCloseDate: opportunity.expected_close_date,
        ownerUserId: opportunity.owner_user_id, closedReason: opportunity.closed_reason,
        createdAt: opportunity.created_at, updatedAt: opportunity.updated_at,
        version: opportunity.version, history,
      };
    },

    updateOpportunity({ actor, opportunityId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        if (!opportunity) throw crmError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity was not found.');
        if (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId) throw crmError(403, 'OPPORTUNITY_UPDATE_FORBIDDEN', 'Only the opportunity owner or Agency Owner may update it.');
        if (opportunity.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The opportunity has changed since it was loaded.');
        if (['won','lost'].includes(opportunity.stage_key)) throw crmError(409, 'OPPORTUNITY_CLOSED', 'A closed opportunity cannot be edited.');
        const name = changes.name ?? opportunity.name;
        const amountMinor = Object.hasOwn(changes, 'amountMinor') ? changes.amountMinor : opportunity.amount_minor;
        const currency = Object.hasOwn(changes, 'currency') ? changes.currency : opportunity.currency;
        const expectedCloseDate = Object.hasOwn(changes, 'expectedCloseDate') ? changes.expectedCloseDate : opportunity.expected_close_date;
        if ((amountMinor === null) !== (currency === null)) throw crmError(422, 'INVALID_AMOUNT_CURRENCY', 'Amount and currency must be supplied or cleared together.');
        database.run(`
          UPDATE opportunities SET name = ?,amount_minor = ?,currency = ?,expected_close_date = ?,
            updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [name, amountMinor, currency, expectedCloseDate, idempotency.now, actor.workspaceId, opportunityId, expectedVersion]);
        const updated = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.updated', entityType: 'opportunity', entityId: opportunityId,
          before: { name: opportunity.name, amountMinor: opportunity.amount_minor, currency: opportunity.currency, expectedCloseDate: opportunity.expected_close_date, version: opportunity.version },
          after: { name, amountMinor, currency, expectedCloseDate, version: updated.version }, at: idempotency.now,
        });
        return { status: 200, body: { data: { opportunity: {
          id: updated.id, name: updated.name, amountMinor: updated.amount_minor, currency: updated.currency,
          expectedCloseDate: updated.expected_close_date, version: updated.version,
        } } } };
      });
    },

    transitionOpportunity({ actor, opportunityId, expectedVersion, toStage, reason, idempotency, historyId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        if (!opportunity) throw crmError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity was not found.');
        if (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId) throw crmError(403, 'OPPORTUNITY_TRANSITION_FORBIDDEN', 'Only the opportunity owner or Agency Owner may transition it.');
        if (opportunity.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The opportunity has changed since it was loaded.');
        if (opportunity.stage_key === toStage) throw crmError(409, 'OPPORTUNITY_STAGE_UNCHANGED', 'The opportunity is already in the requested stage.');
        if (toStage === 'won' && actor.role !== 'agency_owner') throw crmError(403, 'OWNER_APPROVAL_REQUIRED', 'Only the Agency Owner may confirm a won commercial outcome.');
        if (['won','lost'].includes(opportunity.stage_key) && actor.role !== 'agency_owner') throw crmError(403, 'OWNER_REOPEN_REQUIRED', 'Only the Agency Owner may reopen a closed opportunity.');
        const closedReason = ['won','lost'].includes(toStage) ? reason.trim() : null;
        database.run(`
          UPDATE opportunities SET stage_key = ?,closed_reason = ?,updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [toStage, closedReason, idempotency.now, actor.workspaceId, opportunityId, expectedVersion]);
        database.run(`
          INSERT INTO opportunity_stage_history (id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at)
          VALUES (?,?,?,?,?,?,?,?)
        `, [historyId, actor.workspaceId, opportunityId, opportunity.stage_key, toStage, actor.actorId, reason.trim(), idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.stage_changed', entityType: 'opportunity', entityId: opportunityId,
          before: { stageKey: opportunity.stage_key, version: opportunity.version },
          after: { stageKey: toStage, version: opportunity.version + 1 }, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { opportunityId, fromStage: opportunity.stage_key, toStage, version: opportunity.version + 1 } } };
      });
    },

    listActivities({ actor, leadId, clientId, opportunityId, contactId, contextClientId, limit = 100 }) {
      const now = new Date().toISOString();
      const clauses = ['a.workspace_id = ?'];
      const values = [actor.workspaceId];
      if (leadId) { clauses.push('a.lead_id = ?'); values.push(leadId); }
      if (clientId) { clauses.push('a.client_id = ?'); values.push(clientId); }
      if (opportunityId) { clauses.push('a.opportunity_id = ?'); values.push(opportunityId); }
      if (contactId) { clauses.push('a.contact_id = ?'); values.push(contactId); }
      if (contextClientId) { clauses.push('a.context_client_id = ?'); values.push(contextClientId); }
      clauses.push("(a.contact_id IS NULL OR EXISTS (SELECT 1 FROM client_contacts cc WHERE cc.workspace_id = a.workspace_id AND cc.client_id = a.context_client_id AND cc.contact_id = a.contact_id AND cc.valid_to IS NULL))");
      if (actor.role !== 'agency_owner') {
        clauses.push(`(
          EXISTS (SELECT 1 FROM leads l WHERE l.workspace_id = a.workspace_id AND l.id = a.lead_id
            AND (l.owner_user_id = ? OR EXISTS (SELECT 1 FROM workspace_permission_grants g WHERE g.workspace_id = a.workspace_id
              AND g.subject_user_id = ? AND g.permission_key = 'lead.read.all' AND g.status = 'active'
              AND (g.expires_at IS NULL OR g.expires_at > ?))))
          OR EXISTS (SELECT 1 FROM opportunities o WHERE o.workspace_id = a.workspace_id AND o.id = a.opportunity_id AND o.owner_user_id = ?)
          OR (a.client_id IS NOT NULL AND EXISTS (SELECT 1 FROM client_access_grants g WHERE g.workspace_id = a.workspace_id
            AND g.client_id = a.client_id AND g.subject_user_id = ? AND g.status = 'active'
            AND g.scope_key IN ('client.read','activity.read')
            AND (g.starts_at IS NULL OR g.starts_at <= ?) AND (g.expires_at IS NULL OR g.expires_at > ?)
            AND EXISTS (SELECT 1 FROM client_contacts cc WHERE cc.workspace_id = a.workspace_id AND cc.client_id = a.context_client_id AND cc.contact_id = a.contact_id AND cc.valid_to IS NULL)))
          OR (a.contact_id IS NOT NULL AND EXISTS (SELECT 1 FROM client_access_grants g WHERE g.workspace_id = a.workspace_id
            AND g.client_id = a.context_client_id AND g.subject_user_id = ? AND g.status = 'active'
            AND g.scope_key IN ('client.read','activity.read')
            AND (g.starts_at IS NULL OR g.starts_at <= ?) AND (g.expires_at IS NULL OR g.expires_at > ?)))
        )`);
        values.push(actor.actorId, actor.actorId, now, actor.actorId, actor.actorId, now, now, actor.actorId, now, now);
      }
      values.push(Math.min(Math.max(Number(limit) || 100, 1), 100));
      return queryAll(getDatabase(), `
        SELECT a.* FROM activities a WHERE ${clauses.join(' AND ')}
        ORDER BY a.created_at DESC,a.id DESC LIMIT ?
      `, values).map((row) => ({
        id: row.id, leadId: row.lead_id, clientId: row.client_id, contactId: row.contact_id,
        contextClientId: row.context_client_id, opportunityId: row.opportunity_id,
        type: row.type, summary: row.summary, dueAt: row.due_at,
        completedAt: row.completed_at, completedByUserId: row.completed_by_user_id,
        createdByUserId: row.created_by_user_id, createdAt: row.created_at,
        updatedAt: row.updated_at, version: row.version,
      }));
    },

    getActivity({ actor, activityId }) {
      const database = getDatabase();
      const row = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
      if (!row || (row.contact_id && !hasCurrentClientContact(database, actor.workspaceId, row.context_client_id, row.contact_id))) return null;
      if (actor.role !== 'agency_owner') {
        const now = new Date().toISOString();
        let visible = false;
        if (row.lead_id) {
          const lead = queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, row.lead_id]);
          visible = Boolean(lead && (lead.owner_user_id === actor.actorId || queryOne(database, `
            SELECT 1 FROM workspace_permission_grants WHERE workspace_id = ? AND subject_user_id = ?
              AND permission_key = 'lead.read.all' AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
          `, [actor.workspaceId, actor.actorId, now])));
        } else if (row.opportunity_id) {
          const opportunity = queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, row.opportunity_id]);
          visible = Boolean(opportunity && opportunity.owner_user_id === actor.actorId);
        } else if (row.client_id) {
          visible = hasClientGrant(database, actor.workspaceId, row.client_id, actor.actorId, ['client.read','activity.read'], now);
        } else if (row.contact_id) {
          visible = hasCurrentClientContact(database, actor.workspaceId, row.context_client_id, row.contact_id)
            && hasClientGrant(database, actor.workspaceId, row.context_client_id, actor.actorId, ['client.read','activity.read'], now);
        }
        if (!visible) return null;
      }
      return {
        id: row.id, leadId: row.lead_id, clientId: row.client_id, contactId: row.contact_id,
        contextClientId: row.context_client_id, opportunityId: row.opportunity_id,
        type: row.type, summary: row.summary, dueAt: row.due_at,
        completedAt: row.completed_at, completedByUserId: row.completed_by_user_id,
        createdByUserId: row.created_by_user_id, createdAt: row.created_at,
        updatedAt: row.updated_at, version: row.version,
      };
    },

    createActivity({ actor, parent, type, summary, dueAt, reason, idempotency, activityId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (parent.type === 'lead') {
          const lead = queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        } else if (parent.type === 'client') {
          const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'Client was not found.');
          if (actor.role !== 'agency_owner' && !hasClientGrant(database, actor.workspaceId, parent.id, actor.actorId, ['activity.create'], idempotency.now)) {
            throw crmError(403, 'ACTIVITY_CREATE_FORBIDDEN', 'The actor does not have activity.create scope for this client.');
          }
        } else if (parent.type === 'contact') {
          const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.clientId]);
          const contact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          const relationship = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, parent.clientId, parent.id]);
          if (!client || !contact || !relationship) throw crmError(404, 'CONTACT_RELATIONSHIP_NOT_FOUND', 'The contact/client relationship was not found.');
          if (actor.role !== 'agency_owner' && !hasClientGrant(database, actor.workspaceId, parent.clientId, actor.actorId, ['activity.create'], idempotency.now)) {
            throw crmError(403, 'ACTIVITY_CREATE_FORBIDDEN', 'The actor does not have activity.create scope for this client.');
          }
        } else if (parent.type === 'opportunity') {
          const opportunity = queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          if (!opportunity || (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId)) throw crmError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity was not found.');
        } else {
          throw crmError(400, 'INVALID_ACTIVITY_PARENT', 'Exactly one supported Activity parent is required.');
        }
        database.run(`
          INSERT INTO activities (
            id,workspace_id,lead_id,client_id,contact_id,context_client_id,opportunity_id,
            type,summary,due_at,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)
        `, [
          activityId, actor.workspaceId, parent.type === 'lead' ? parent.id : null,
          parent.type === 'client' ? parent.id : null, parent.type === 'contact' ? parent.id : null,
          parent.type === 'contact' ? parent.clientId : null, parent.type === 'opportunity' ? parent.id : null,
          type, summary.trim(), dueAt ?? null, actor.actorId, idempotency.now, idempotency.now,
        ]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'activity.created', entityType: 'activity', entityId: activityId,
          after: { id: activityId, parent, type, summary: summary.trim(), dueAt: dueAt ?? null }, reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { activity: {
          id: activityId, parent, type, summary: summary.trim(), dueAt: dueAt ?? null,
          completedAt: null, createdByUserId: actor.actorId, createdAt: idempotency.now, version: 1,
        } } } };
      });
    },

    updateActivity({ actor, activityId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const activity = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        if (!activity || (activity.contact_id && !hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id))) throw crmError(404, 'ACTIVITY_NOT_FOUND', 'Activity was not found.');
        if (activity.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The activity has changed since it was loaded.');
        const canUpdate = actor.role === 'agency_owner'
          || (activity.created_by_user_id === actor.actorId && (
            (activity.lead_id && queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId)
            || (activity.opportunity_id && queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId)
            || (activity.client_id && hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.update_own'], idempotency.now))
            || (activity.contact_id && hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id) && hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.update_own'], idempotency.now))
          ));
        if (!canUpdate) throw crmError(403, 'ACTIVITY_UPDATE_FORBIDDEN', 'The actor cannot update this Activity.');
        if (activity.completed_at) throw crmError(409, 'ACTIVITY_ALREADY_COMPLETED', 'A completed Activity cannot be edited.');
        const type = Object.hasOwn(changes, 'type') ? changes.type : activity.type;
        const summary = Object.hasOwn(changes, 'summary') ? changes.summary.trim() : activity.summary;
        const dueAt = Object.hasOwn(changes, 'dueAt') ? changes.dueAt : activity.due_at;
        database.run('UPDATE activities SET type = ?,summary = ?,due_at = ?,updated_at = ?,version = version + 1 WHERE workspace_id = ? AND id = ? AND version = ?', [
          type, summary, dueAt, idempotency.now, actor.workspaceId, activityId, expectedVersion,
        ]);
        const updated = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'activity.updated', entityType: 'activity', entityId: activityId,
          before: { type: activity.type, summary: activity.summary, dueAt: activity.due_at, version: activity.version },
          after: { type, summary, dueAt, version: updated.version }, at: idempotency.now,
        });
        return { status: 200, body: { data: { activity: {
          id: updated.id, type: updated.type, summary: updated.summary, dueAt: updated.due_at, version: updated.version,
        } } } };
      });
    },

    completeActivity({ actor, activityId, idempotency, auditId, reason }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const activity = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        if (!activity || (activity.contact_id && !hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id))) throw crmError(404, 'ACTIVITY_NOT_FOUND', 'Activity was not found.');
        if (activity.completed_at) return { status: 200, body: { data: { activityId, completedAt: activity.completed_at, completedByUserId: activity.completed_by_user_id } } };
        const canComplete = actor.role === 'agency_owner'
          || (activity.created_by_user_id === actor.actorId && (
            (activity.lead_id && queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId)
            || (activity.opportunity_id && queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId)
            || (activity.client_id && hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.update_own'], idempotency.now))
            || (activity.contact_id && hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id) && hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.update_own'], idempotency.now))
          ));
        if (!canComplete) throw crmError(403, 'ACTIVITY_COMPLETE_FORBIDDEN', 'The actor cannot complete this Activity.');
        database.run('UPDATE activities SET completed_at = ?,completed_by_user_id = ?,updated_at = ?,version = version + 1 WHERE workspace_id = ? AND id = ?', [
          idempotency.now, actor.actorId, idempotency.now, actor.workspaceId, activityId,
        ]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'activity.completed', entityType: 'activity', entityId: activityId,
          before: { completedAt: null }, after: { completedAt: idempotency.now, completedByUserId: actor.actorId },
          reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { activityId, completedAt: idempotency.now, completedByUserId: actor.actorId } } };
      });
    },

    createClient({ actor, payload, idempotency, clientId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may create clients directly.');
        const normalizedName = payload.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const candidates = queryAll(database, `
          SELECT id,name,website_host FROM clients
          WHERE workspace_id = ? AND normalized_name = ? AND status = 'active'
          ORDER BY created_at DESC LIMIT 10
        `, [actor.workspaceId, normalizedName]);
        if (candidates.length) throw crmError(409, 'DUPLICATE_CLIENT_REVIEW_REQUIRED', 'A client with this normalized name already exists.', { candidates });
        database.run(`
          INSERT INTO clients (id,workspace_id,name,normalized_name,website_host,status,created_by_user_id,created_at,updated_at,version)
          VALUES (?,?,?,?,?,'active',?,?,?,1)
        `, [clientId, actor.workspaceId, payload.name.trim(), normalizedName, payload.websiteHost ?? null, actor.actorId, idempotency.now, idempotency.now]);
        const client = { id: clientId, name: payload.name.trim(), websiteHost: payload.websiteHost ?? null, status: 'active', version: 1 };
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.created', entityType: 'client', entityId: clientId,
          after: client, reason: payload.reason ?? null, at: idempotency.now,
        });
        return { status: 201, body: { data: { client } } };
      });
    },

    updateClient({ actor, clientId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const client = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ? AND status = \'active\'', [actor.workspaceId, clientId]);
        if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'Client was not found.');
        const canUpdate = actor.role === 'agency_owner' || Boolean(queryOne(database, `
          SELECT 1 FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
            AND scope_key = 'client.update_profile' AND status = 'active'
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, clientId, actor.actorId, idempotency.now, idempotency.now]));
        if (!canUpdate) throw crmError(403, 'CLIENT_UPDATE_FORBIDDEN', 'The actor does not have client.update_profile scope.');
        if (client.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The client has changed since it was loaded.');
        const name = changes.name ?? client.name;
        const normalizedName = name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const websiteHost = Object.hasOwn(changes, 'websiteHost') ? changes.websiteHost : client.website_host;
        database.run(`
          UPDATE clients SET name = ?,normalized_name = ?,website_host = ?,updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [name, normalizedName, websiteHost, idempotency.now, actor.workspaceId, clientId, expectedVersion]);
        const updated = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, clientId]);
        const mapped = { id: updated.id, name: updated.name, websiteHost: updated.website_host, version: updated.version, updatedAt: updated.updated_at };
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.updated', entityType: 'client', entityId: clientId,
          before: { name: client.name, websiteHost: client.website_host, version: client.version },
          after: mapped, at: idempotency.now,
        });
        return { status: 200, body: { data: { client: mapped } } };
      });
    },

    listContacts({ actor, search }) {
      const clauses = ['c.workspace_id = ?'];
      const values = [actor.workspaceId];
      if (actor.role !== 'agency_owner') {
        clauses.push(`EXISTS (
          SELECT 1 FROM client_contacts cc
          JOIN client_access_grants g ON g.workspace_id = cc.workspace_id AND g.client_id = cc.client_id
          WHERE cc.workspace_id = c.workspace_id AND cc.contact_id = c.id AND cc.valid_to IS NULL
            AND g.subject_user_id = ? AND g.status = 'active'
            AND g.scope_key IN ('client.read','contact.read','contact.link')
            AND (g.starts_at IS NULL OR g.starts_at <= ?)
            AND (g.expires_at IS NULL OR g.expires_at > ?)
        )`);
        const now = new Date().toISOString();
        values.push(actor.actorId, now, now);
      }
      if (search) {
        clauses.push('(c.first_name LIKE ? OR c.last_name LIKE ? OR c.email LIKE ? OR c.phone LIKE ?)');
        const pattern = `%${search}%`;
        values.push(pattern, pattern, pattern, pattern);
      }
      return queryAll(getDatabase(), `
        SELECT c.id,c.first_name,c.last_name,c.email,c.phone,c.job_title,c.created_at,c.updated_at,c.version
        FROM contacts c WHERE ${clauses.join(' AND ')}
        ORDER BY c.last_name COLLATE NOCASE,c.first_name COLLATE NOCASE,c.id LIMIT 100
      `, values).map((row) => ({
        id: row.id, firstName: row.first_name, lastName: row.last_name, email: row.email,
        phone: row.phone, jobTitle: row.job_title, createdAt: row.created_at,
        updatedAt: row.updated_at, version: row.version,
      }));
    },

    createContact({ actor, payload, idempotency, contactId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may create unlinked contacts.');
        const normalizedEmail = payload.email ? payload.email.normalize('NFKC').trim().toLowerCase() : null;
        const normalizedPhone = payload.phone ? payload.phone.replace(/[^+0-9]/g, '') : null;
        if (normalizedEmail) {
          const existing = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND normalized_email = ?', [actor.workspaceId, normalizedEmail]);
          if (existing) throw crmError(409, 'DUPLICATE_CONTACT', 'A contact with this email already exists.', { contactId: existing.id });
        }
        database.run(`
          INSERT INTO contacts (
            id,workspace_id,first_name,last_name,email,normalized_email,phone,normalized_phone,
            job_title,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)
        `, [
          contactId, actor.workspaceId, payload.firstName.trim(), payload.lastName?.trim() || '',
          payload.email?.trim() || null, normalizedEmail, payload.phone?.trim() || null,
          normalizedPhone, payload.jobTitle?.trim() || null, actor.actorId, idempotency.now, idempotency.now,
        ]);
        const contact = { id: contactId, firstName: payload.firstName.trim(), lastName: payload.lastName?.trim() || '', email: payload.email?.trim() || null, phone: payload.phone?.trim() || null, jobTitle: payload.jobTitle?.trim() || null, version: 1 };
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'contact.created', entityType: 'contact', entityId: contactId,
          after: contact, at: idempotency.now,
        });
        return { status: 201, body: { data: { contact } } };
      });
    },

    linkClientContact({ actor, clientId, contactId, relationshipTitle, isPrimary, isBillingContact, validFrom, idempotency, relationshipId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ? AND status = \'active\'', [actor.workspaceId, clientId]);
        const contact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND id = ?', [actor.workspaceId, contactId]);
        if (!client || !contact) throw crmError(404, 'CLIENT_OR_CONTACT_NOT_FOUND', 'Client or contact was not found.');
        const canLink = actor.role === 'agency_owner' || Boolean(queryOne(database, `
          SELECT 1 FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
            AND scope_key = 'contact.link' AND status = 'active'
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, clientId, actor.actorId, idempotency.now, idempotency.now]));
        if (!canLink) throw crmError(403, 'CONTACT_LINK_FORBIDDEN', 'The actor does not have contact.link scope for this client.');
        const existing = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, clientId, contactId]);
        if (existing) throw crmError(409, 'CONTACT_ALREADY_LINKED', 'This contact is already linked to the client.');
        if (isPrimary) {
          const primary = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND valid_to IS NULL AND is_primary = 1', [actor.workspaceId, clientId]);
          if (primary) throw crmError(409, 'PRIMARY_CONTACT_EXISTS', 'The client already has an active primary contact.');
        }
        database.run(`
          INSERT INTO client_contacts (
            id,workspace_id,client_id,contact_id,relationship_title,is_primary,is_billing_contact,
            valid_from,created_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,1)
        `, [relationshipId, actor.workspaceId, clientId, contactId, relationshipTitle ?? null, isPrimary ? 1 : 0, isBillingContact ? 1 : 0, validFrom ?? idempotency.now, idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.contact_linked', entityType: 'client', entityId: clientId,
          after: { relationshipId, contactId, isPrimary: Boolean(isPrimary), isBillingContact: Boolean(isBillingContact) }, at: idempotency.now,
        });
        return { status: 201, body: { data: { relationshipId, clientId, contactId, isPrimary: Boolean(isPrimary), isBillingContact: Boolean(isBillingContact) } } };
      });
    },

    unlinkClientContact({ actor, clientId, contactId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const relationship = queryOne(database, 'SELECT * FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, clientId, contactId]);
        if (!relationship) throw crmError(404, 'CLIENT_CONTACT_NOT_FOUND', 'The active client/contact relationship was not found.');
        const canLink = actor.role === 'agency_owner' || Boolean(queryOne(database, `
          SELECT 1 FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
            AND scope_key = 'contact.link' AND status = 'active'
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, clientId, actor.actorId, idempotency.now, idempotency.now]));
        if (!canLink) throw crmError(403, 'CONTACT_LINK_FORBIDDEN', 'The actor does not have contact.link scope for this client.');
        database.run(`
          UPDATE client_contacts SET valid_to = ?,ended_at = ?,ended_by_user_id = ?,
            is_primary = 0,is_billing_contact = 0,version = version + 1
          WHERE id = ? AND valid_to IS NULL
        `, [idempotency.now, idempotency.now, actor.actorId, relationship.id]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.contact_unlinked', entityType: 'client', entityId: clientId,
          before: { relationshipId: relationship.id, contactId, isPrimary: Boolean(relationship.is_primary) },
          reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { relationshipId: relationship.id, clientId, contactId, endedAt: idempotency.now } } };
      });
    },

    listClients({ actor }) {
      const clauses = ['c.workspace_id = ?', "c.status = 'active'"];
      const values = [actor.workspaceId];
      if (actor.role !== 'agency_owner') {
        clauses.push(`(
          EXISTS (
            SELECT 1 FROM client_access_grants g
            WHERE g.workspace_id = c.workspace_id AND g.client_id = c.id
              AND g.subject_user_id = ? AND g.status = 'active'
              AND (g.starts_at IS NULL OR g.starts_at <= ?)
              AND (g.expires_at IS NULL OR g.expires_at > ?)
              AND g.scope_key IN ('client.read','client.update_profile')
          )
          OR EXISTS (
            SELECT 1 FROM opportunities o
            WHERE o.workspace_id = c.workspace_id AND o.client_id = c.id AND o.owner_user_id = ?
          )
        )`);
        const now = new Date().toISOString();
        values.push(actor.actorId, now, now, actor.actorId);
      }
      return queryAll(getDatabase(), `
        SELECT c.id,c.name,c.website_host,c.status,c.created_at,c.updated_at,c.version,
          (SELECT COUNT(*) FROM client_contacts cc WHERE cc.workspace_id = c.workspace_id AND cc.client_id = c.id AND cc.valid_to IS NULL) AS active_contact_count
        FROM clients c WHERE ${clauses.join(' AND ')}
        ORDER BY c.name COLLATE NOCASE,c.id
      `, values).map((row) => ({
        id: row.id, name: row.name, websiteHost: row.website_host, status: row.status,
        createdAt: row.created_at, updatedAt: row.updated_at, version: row.version,
        activeContactCount: row.active_contact_count,
      }));
    },

    getClient({ actor, clientId }) {
      const now = new Date().toISOString();
      const client = queryOne(getDatabase(), `
        SELECT c.* FROM clients c
        WHERE c.workspace_id = ? AND c.id = ? AND c.status = 'active'
          AND (
            ? = 'agency_owner'
            OR EXISTS (
              SELECT 1 FROM client_access_grants g
              WHERE g.workspace_id = c.workspace_id AND g.client_id = c.id
                AND g.subject_user_id = ? AND g.status = 'active'
                AND (g.starts_at IS NULL OR g.starts_at <= ?)
                AND (g.expires_at IS NULL OR g.expires_at > ?)
                AND g.scope_key IN ('client.read','client.update_profile')
            )
            OR EXISTS (
              SELECT 1 FROM opportunities o
              WHERE o.workspace_id = c.workspace_id AND o.client_id = c.id AND o.owner_user_id = ?
            )
          )
      `, [actor.workspaceId, clientId, actor.role, actor.actorId, now, now, actor.actorId]);
      if (!client) return null;
      const contacts = queryAll(getDatabase(), `
        SELECT cc.id AS relationship_id,cc.is_primary,cc.is_billing_contact,cc.valid_from,
          c.id,c.first_name,c.last_name,c.email,c.phone,c.job_title
        FROM client_contacts cc JOIN contacts c
          ON c.workspace_id = cc.workspace_id AND c.id = cc.contact_id
        WHERE cc.workspace_id = ? AND cc.client_id = ? AND cc.valid_to IS NULL
        ORDER BY cc.is_primary DESC,c.last_name,c.first_name
      `, [actor.workspaceId, clientId]).map((row) => ({
        relationshipId: row.relationship_id, id: row.id, firstName: row.first_name,
        lastName: row.last_name, email: row.email, phone: row.phone, jobTitle: row.job_title,
        isPrimary: Boolean(row.is_primary), isBillingContact: Boolean(row.is_billing_contact),
        validFrom: row.valid_from,
      }));
      return {
        id: client.id, name: client.name, websiteHost: client.website_host,
        status: client.status, createdAt: client.created_at, updatedAt: client.updated_at,
        version: client.version, contacts,
      };
    },

    listClientAccessGrants({ actor, clientId }) {
      if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may list client access grants.');
      const client = queryOne(getDatabase(), 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, clientId]);
      if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'Client was not found.');
      return queryAll(getDatabase(), `
        SELECT id,client_id,subject_user_id,scope_key,status,created_at,starts_at,expires_at,
          revoked_at,revoked_by_user_id,revocation_reason
        FROM client_access_grants WHERE workspace_id = ? AND client_id = ?
        ORDER BY created_at DESC,id
      `, [actor.workspaceId, clientId]).map((row) => ({
        id: row.id, clientId: row.client_id, userId: row.subject_user_id, scope: row.scope_key,
        status: row.status, createdAt: row.created_at, startsAt: row.starts_at,
        expiresAt: row.expires_at, revokedAt: row.revoked_at,
        revokedByUserId: row.revoked_by_user_id, revocationReason: row.revocation_reason,
      }));
    },

    createClientAccessGrants({ actor, clientId, userId, scopes, startsAt, expiresAt, reason, idempotency, grantIds, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may grant client access.');
        if (userId === actor.actorId) throw crmError(403, 'SELF_GRANT_FORBIDDEN', 'Self-grants are not allowed.');
        const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, clientId]);
        const member = queryOne(database, "SELECT user_id FROM workspace_memberships WHERE workspace_id = ? AND user_id = ? AND status = 'active'", [actor.workspaceId, userId]);
        if (!client || !member) throw crmError(404, 'CLIENT_OR_MEMBER_NOT_FOUND', 'Client or active workspace member was not found.');
        const allowed = new Set(['client.read','client.update_profile','contact.read','contact.link','activity.read','activity.create','activity.update_own','opportunity.read']);
        if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > 9
          || new Set(scopes).size !== scopes.length || scopes.some((scope) => !allowed.has(scope))) {
          throw crmError(400, 'INVALID_GRANT_SCOPES', 'The grant scopes are invalid or duplicated.');
        }
        database.run("UPDATE client_access_grants SET status = 'expired' WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?", [actor.workspaceId, clientId, userId, idempotency.now]);
        const existing = queryAll(database, `
          SELECT scope_key FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ? AND status = 'active'
        `, [actor.workspaceId, clientId, userId]).map((row) => row.scope_key);
        if (scopes.some((scope) => existing.includes(scope))) {
          throw crmError(409, 'ACTIVE_GRANT_EXISTS', 'At least one requested scope is already active; no grants were created.');
        }
        const grants = [];
        for (let index = 0; index < scopes.length; index += 1) {
          const id = grantIds[index];
          database.run(`
            INSERT INTO client_access_grants (
              id,workspace_id,client_id,subject_user_id,granted_by_user_id,scope_key,status,
              created_at,starts_at,expires_at
            ) VALUES (?,?,?,?,?,?,'active',?,?,?)
          `, [id, actor.workspaceId, clientId, userId, actor.actorId, scopes[index], idempotency.now, startsAt, expiresAt]);
          grants.push({ id, clientId, userId, scope: scopes[index], status: 'active', startsAt, expiresAt });
        }
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.access_grants_created', entityType: 'client', entityId: clientId,
          after: { userId, grantIds: grants.map((grant) => grant.id), scopes }, reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { grants, auditEventId: auditId } } };
      });
    },

    revokeClientAccessGrant({ actor, clientId, grantId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may revoke client access.');
        const grant = queryOne(database, 'SELECT * FROM client_access_grants WHERE workspace_id = ? AND client_id = ? AND id = ?', [actor.workspaceId, clientId, grantId]);
        if (!grant) throw crmError(404, 'GRANT_NOT_FOUND', 'Client access grant was not found.');
        if (grant.status !== 'active' || (grant.expires_at && Date.parse(grant.expires_at) <= Date.parse(idempotency.now))) {
          if (grant.status === 'active') database.run("UPDATE client_access_grants SET status = 'expired' WHERE id = ?", [grantId]);
          return { status: 200, body: { data: { grant: {
            id: grant.id, clientId, userId: grant.subject_user_id, scope: grant.scope_key,
            status: grant.status === 'active' ? 'expired' : grant.status,
            revokedAt: grant.revoked_at, revokedByUserId: grant.revoked_by_user_id,
          } } } };
        }
        database.run(`
          UPDATE client_access_grants SET status = 'revoked',revoked_at = ?,revoked_by_user_id = ?,revocation_reason = ?
          WHERE workspace_id = ? AND client_id = ? AND id = ? AND status = 'active'
        `, [idempotency.now, actor.actorId, reason, actor.workspaceId, clientId, grantId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.access_grant_revoked', entityType: 'client', entityId: clientId,
          before: { grantId, scope: grant.scope_key, userId: grant.subject_user_id, status: 'active' },
          after: { grantId, status: 'revoked' }, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { grant: {
          id: grantId, clientId, userId: grant.subject_user_id, scope: grant.scope_key,
          status: 'revoked', revokedAt: idempotency.now, revokedByUserId: actor.actorId,
        } } } };
      });
    },

    createWorkspacePermissionGrants({ actor, userId, permissions, expiresAt, reason, idempotency, grantIds, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may grant workspace permissions.');
        if (userId === actor.actorId) throw crmError(403, 'SELF_GRANT_FORBIDDEN', 'Self-grants are not allowed.');
        const member = queryOne(database, `
          SELECT user_id FROM workspace_memberships
          WHERE workspace_id = ? AND user_id = ? AND status = 'active'
            AND role IN ('sales','agency_operator')
        `, [actor.workspaceId, userId]);
        if (!member) throw crmError(404, 'MEMBER_NOT_FOUND', 'An active Sales or Operator member was not found.');
        const allowed = new Set(['lead.convert','lead.read.all']);
        if (!Array.isArray(permissions) || permissions.length < 1 || permissions.length > 2
          || new Set(permissions).size !== permissions.length || permissions.some((permission) => !allowed.has(permission))) {
          throw crmError(400, 'INVALID_WORKSPACE_PERMISSIONS', 'The workspace permission list is invalid or duplicated.');
        }
        database.run("UPDATE workspace_permission_grants SET status = 'expired' WHERE workspace_id = ? AND subject_user_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?", [actor.workspaceId, userId, idempotency.now]);
        const existing = queryAll(database, `
          SELECT permission_key FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND status = 'active'
        `, [actor.workspaceId, userId]).map((row) => row.permission_key);
        if (permissions.some((permission) => existing.includes(permission))) {
          throw crmError(409, 'ACTIVE_PERMISSION_EXISTS', 'At least one requested permission is already active; no grants were created.');
        }
        const grants = [];
        for (let index = 0; index < permissions.length; index += 1) {
          const id = grantIds[index];
          database.run(`
            INSERT INTO workspace_permission_grants (
              id,workspace_id,subject_user_id,permission_key,granted_by_user_id,status,created_at,expires_at,reason
            ) VALUES (?,?,?,?,?,'active',?,?,?)
          `, [id, actor.workspaceId, userId, permissions[index], actor.actorId, idempotency.now, expiresAt, reason]);
          grants.push({ id, userId, permission: permissions[index], status: 'active', expiresAt });
        }
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'workspace.permission_grants_created', entityType: 'user', entityId: userId,
          after: { grantIds: grants.map((grant) => grant.id), permissions }, reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { grants, auditEventId: auditId } } };
      });
    },

    revokeWorkspacePermissionGrant({ actor, userId, grantId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may revoke workspace permissions.');
        const grant = queryOne(database, 'SELECT * FROM workspace_permission_grants WHERE workspace_id = ? AND subject_user_id = ? AND id = ?', [actor.workspaceId, userId, grantId]);
        if (!grant) throw crmError(404, 'GRANT_NOT_FOUND', 'Workspace permission grant was not found.');
        if (grant.status !== 'active' || (grant.expires_at && Date.parse(grant.expires_at) <= Date.parse(idempotency.now))) {
          if (grant.status === 'active') database.run("UPDATE workspace_permission_grants SET status = 'expired' WHERE id = ?", [grantId]);
          return { status: 200, body: { data: { grant: {
            id: grant.id, userId, permission: grant.permission_key,
            status: grant.status === 'active' ? 'expired' : grant.status, revokedAt: grant.revoked_at,
          } } } };
        }
        database.run(`
          UPDATE workspace_permission_grants SET status = 'revoked',revoked_at = ?,revoked_by_user_id = ?
          WHERE workspace_id = ? AND subject_user_id = ? AND id = ? AND status = 'active'
        `, [idempotency.now, actor.actorId, actor.workspaceId, userId, grantId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'workspace.permission_grant_revoked', entityType: 'user', entityId: userId,
          before: { grantId, permission: grant.permission_key, status: 'active' },
          after: { grantId, status: 'revoked' }, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { grant: {
          id: grantId, userId, permission: grant.permission_key, status: 'revoked', revokedAt: idempotency.now,
        } } } };
      });
    },

    authorizeIdempotencyReplay({ actor, route, response, now }) {
      const database = getDatabase();
      const leadIdFromRoute = route.startsWith('/leads/') ? route.split('/')[2] : null;
      if (route === '/leads' || leadIdFromRoute) {
        const leadId = response?.data?.lead?.id || leadIdFromRoute;
        if (!leadId) return false;
        const lead = queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead) return false;
        const owner = actor.role === 'agency_owner';
        const assigned = lead.owner_user_id === actor.actorId;
        const readAll = owner || Boolean(queryOne(database, `
          SELECT 1 FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.read.all'
            AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, actor.actorId, now]));
        if (route.endsWith('/assignment')) return owner;
        if (route.endsWith('/convert')) {
          const canConvert = owner || (['sales','agency_operator'].includes(actor.role)
            && Boolean(queryOne(database, `
              SELECT 1 FROM workspace_permission_grants
              WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.convert'
                AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
            `, [actor.workspaceId, actor.actorId, now])));
          return (owner || assigned || readAll) && canConvert;
        }
        if (route === '/leads') return owner || assigned || readAll;
        return owner || assigned;
      }
      if (route === '/clients' || route === '/contacts' || route.startsWith('/workspace/members/')
        || (route.startsWith('/clients/') && route.includes('/access-grants'))) return actor.role === 'agency_owner';
      const clientIdFromRoute = route.startsWith('/clients/') ? route.split('/')[2] : null;
      if (clientIdFromRoute) {
        if (actor.role === 'agency_owner') return true;
        const clientId = clientIdFromRoute;
        if (route.includes('/contacts')) return hasClientGrant(database, actor.workspaceId, clientId, actor.actorId, ['contact.link'], now);
        return hasClientGrant(database, actor.workspaceId, clientId, actor.actorId, ['client.update_profile'], now);
      }
      if (route === '/opportunities') {
        const opportunityId = response?.data?.opportunity?.id;
        const opportunity = opportunityId ? queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]) : null;
        if (!opportunity || opportunity.owner_user_id !== actor.actorId && actor.role !== 'agency_owner') return false;
        if (actor.role === 'agency_owner') return true;
        const lead = opportunity.lead_id ? queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunity.lead_id]) : null;
        return Boolean(lead && lead.owner_user_id === actor.actorId);
      }
      if (route.startsWith('/opportunities/')) {
        const opportunityId = response?.data?.opportunityId || route.split('/')[2];
        const opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        if (!opportunity) return false;
        const owner = actor.role === 'agency_owner';
        if (!owner && opportunity.owner_user_id !== actor.actorId) return false;
        if (route.endsWith('/transitions')) {
          if (response?.data?.toStage === 'won' && !owner) return false;
          if (['won','lost'].includes(response?.data?.fromStage) && !owner) return false;
        }
        return true;
      }
      if (route.startsWith('/activities')) {
        const activityId = response?.data?.activity?.id || response?.data?.activityId || (route.startsWith('/activities/') ? route.split('/')[2] : null);
        if (!activityId) return false;
        const activity = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        if (!activity || (activity.contact_id && !hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id))) return false;
        const owner = actor.role === 'agency_owner';
        if (route === '/activities') {
          if (activity.created_by_user_id !== actor.actorId) return false;
          if (owner) return true;
          if (activity.lead_id) return queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId;
          if (activity.opportunity_id) return queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId;
          if (activity.client_id) return hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.create'], now);
          if (activity.contact_id) return hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.create'], now);
          return false;
        }
        if (owner) return true;
        if (activity.created_by_user_id !== actor.actorId) return false;
        if (activity.lead_id) return queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId;
        if (activity.opportunity_id) return queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId;
        if (activity.client_id) return hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.update_own'], now);
        if (activity.contact_id) return hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.update_own'], now);
        return false;
      }
      return false;
    },

    getOwnerRecoveryState() {
      return queryOne(getDatabase(), `
        SELECT obs.*, u.status AS owner_status
        FROM owner_bootstrap_state obs
        LEFT JOIN users u ON u.id = obs.completed_by_user_id
        WHERE obs.id = 1
      `);
    },

    prepareOwnerRecovery({ operationId, secretHash, newPasswordHash, newRecoverySecretHash, newRecoverySecretExpiresAt, now, auditId, backupHash }) {
      return withTransaction(getDatabase, persist, (database) => {
        const state = queryOne(database, 'SELECT * FROM owner_bootstrap_state WHERE id = 1');
        if (!state || !state.completed_at || !state.completed_by_user_id) {
          throw crmError(409, 'OWNER_BOOTSTRAP_INCOMPLETE', 'Owner bootstrap has not been completed.');
        }
        if (state.pending_recovery_operation_id) {
          if (state.pending_recovery_operation_id !== operationId) {
            throw crmError(409, 'RECOVERY_ALREADY_PENDING', 'A previous owner recovery operation must be resumed first.');
          }
          return { generation: state.pending_recovery_generation, resumed: true, backupHash: state.pending_backup_sha256, workspaceId: state.workspace_id, ownerUserId: state.completed_by_user_id };
        }
        if (state.recovery_secret_hash !== secretHash || state.recovery_secret_used_at
          || state.recovery_secret_generation !== state.security_generation_mirror
          || !state.recovery_secret_expires_at || Date.parse(state.recovery_secret_expires_at) <= Date.parse(now)) {
          throw crmError(403, 'RECOVERY_SECRET_INVALID', 'The recovery secret is invalid, expired, or already used.');
        }
        const generation = state.security_generation_mirror + 1;
        database.run(`
          UPDATE owner_bootstrap_state
          SET pending_recovery_operation_id = ?, pending_recovery_generation = ?,
              pending_password_hash = ?, pending_recovery_secret_hash = ?,
              pending_recovery_secret_expires_at = ?,pending_backup_sha256 = ?
          WHERE id = 1 AND pending_recovery_operation_id IS NULL
        `, [operationId, generation, newPasswordHash, newRecoverySecretHash, newRecoverySecretExpiresAt, backupHash]);
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,after_json,reason,occurred_at)
          VALUES (?,?,?,'local_admin','owner.recovery.started','owner_bootstrap',?,?,'Offline owner recovery prepared',?)
        `, [auditId, state.workspace_id, state.completed_by_user_id, String(state.id), JSON.stringify({ operationId, generation, backupHash }), now]);
        return { generation, resumed: false, workspaceId: state.workspace_id, ownerUserId: state.completed_by_user_id };
      });
    },

    completeOwnerRecovery({ operationId, generation, now, auditId, backupHash }) {
      return withTransaction(getDatabase, persist, (database) => {
        const state = queryOne(database, 'SELECT * FROM owner_bootstrap_state WHERE id = 1');
        if (!state || state.pending_recovery_operation_id !== operationId
          || state.pending_recovery_generation !== generation
          || state.pending_backup_sha256 !== backupHash
          || generation !== state.security_generation_mirror + 1) {
          throw crmError(409, 'RECOVERY_OPERATION_MISMATCH', 'The pending recovery operation does not match the security state.');
        }
        const owner = queryOne(database, `
          SELECT user_id FROM workspace_memberships
          WHERE workspace_id = ? AND role = 'agency_owner' AND status = 'active'
          ORDER BY rowid LIMIT 1
        `, [state.workspace_id]);
        if (!owner) throw crmError(409, 'OWNER_MEMBERSHIP_MISSING', 'The active Agency Owner membership is missing.');
        database.run('UPDATE users SET password_hash = ?,updated_at = ? WHERE id = ?', [state.pending_password_hash, now, owner.user_id]);
        database.run('UPDATE auth_sessions SET revoked_at = ?,version = version + 1 WHERE user_id = ? AND revoked_at IS NULL', [now, owner.user_id]);
        database.run(`
          UPDATE owner_bootstrap_state
          SET recovery_secret_hash = ?,recovery_secret_generation = ?,
              recovery_secret_used_at = NULL,recovery_secret_expires_at = ?,
              security_generation_mirror = ?,last_recovery_operation_id = ?,
              pending_recovery_operation_id = NULL,pending_recovery_generation = NULL,
              pending_password_hash = NULL,pending_recovery_secret_hash = NULL,
              pending_recovery_secret_expires_at = NULL,pending_backup_sha256 = NULL
          WHERE id = 1
        `, [state.pending_recovery_secret_hash, generation, state.pending_recovery_secret_expires_at, generation, operationId]);
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,before_json,after_json,reason,correlation_id,occurred_at)
          VALUES (?,?,?,'local_admin','owner.recovery.completed','owner_bootstrap',?,?,?,?,?,?)
        `, [
          auditId, state.workspace_id, owner.user_id, String(state.id),
          JSON.stringify({ securityGeneration: state.security_generation_mirror }),
          JSON.stringify({ securityGeneration: generation, sessionsRevoked: true, backupHash }),
          'Offline owner recovery completed', operationId, now,
        ]);
        return { workspaceId: state.workspace_id, ownerUserId: owner.user_id, generation };
      });
    },

    bootstrapOwner(owner, recovery) {
      return withTransaction(getDatabase, persist, (database) => {
        const state = queryOne(database, 'SELECT completed_at FROM owner_bootstrap_state WHERE id = 1');
        const existingOwner = queryOne(database, "SELECT user_id FROM workspace_memberships WHERE role = 'agency_owner' AND status = 'active' LIMIT 1");
        if (!state || state.completed_at || existingOwner) throw new Error('Owner bootstrap has already been completed.');
        const workspace = queryOne(database, "SELECT id FROM agency_workspaces WHERE status = 'active' ORDER BY rowid LIMIT 1");
        if (!workspace) throw new Error('No active agency workspace exists.');
        database.run(`
          INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
          VALUES (?,?,?,?,?,'active',?,?)
        `, [owner.userId, owner.email, owner.normalizedEmail, owner.displayName, owner.passwordHash, owner.at, owner.at]);
        database.run(`
          INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
          VALUES (?,?,'agency_owner','active',?,?)
        `, [workspace.id, owner.userId, owner.at, owner.at]);
        database.run(`
          UPDATE owner_bootstrap_state
          SET completed_at = ?, completed_by_user_id = ?,
              recovery_secret_hash = ?, recovery_secret_generation = ?,
              recovery_secret_used_at = NULL, recovery_secret_expires_at = ?,
              security_generation_mirror = ?, last_recovery_operation_id = NULL,
              pending_recovery_operation_id = NULL, pending_recovery_generation = NULL
          WHERE id = 1 AND completed_at IS NULL
        `, [
          owner.at, owner.userId, recovery.secretHash, recovery.generation,
          recovery.expiresAt, recovery.generation,
        ]);
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,reason,occurred_at)
          VALUES (?,?,?,'local_admin','owner.bootstrap.completed','user',?,'Offline first-owner bootstrap',?)
        `, [owner.auditId, workspace.id, owner.userId, owner.userId, owner.at]);
        return { workspaceId: workspace.id, userId: owner.userId };
      });
    },
  });
}
)) {
        throw crmError(400, 'INVALID_MEMBER', 'The workspace member details are invalid.');
      }
      return withTransaction(getDatabase, persist, (database) => {
        const owner = queryOne(database, `
          SELECT 1 FROM workspace_memberships
          WHERE workspace_id = ? AND user_id = ? AND role = 'agency_owner' AND status = 'active'
        `, [actor.workspaceId, actor.actorId]);
        if (!owner) throw crmError(403, 'OWNER_MEMBERSHIP_REQUIRED', 'An active Agency Owner membership is required.');
        if (queryOne(database, 'SELECT 1 FROM users WHERE normalized_email = ?', [normalizedEmail])) {
          throw crmError(409, 'EMAIL_ALREADY_REGISTERED', 'A user with this email address already exists.');
        }
        database.run(`
          INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
          VALUES (?,?,?,?,?,'active',?,?)
        `, [ids.userId, email, normalizedEmail, displayName, payload.passwordHash, now, now]);
        database.run(`
          INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
          VALUES (?,?,?,'active',?,?)
        `, [actor.workspaceId, ids.userId, payload.role, now, now]);
        const member = {
          id: ids.userId, email, displayName, role: payload.role, status: 'active',
        };
        insertAudit(database, {
          id: ids.auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'workspace.member_created', entityType: 'workspace_membership',
          entityId: ids.userId, after: member, reason: payload.reason, at: now,
        });
        return { status: 201, body: { data: { member } } };
      });
    },

    listWorkspaceMembers({ actor }) {
      if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may list workspace members.');
      return queryAll(getDatabase(), `
        SELECT u.id,u.email,u.display_name,wm.role,wm.status
        FROM workspace_memberships wm JOIN users u ON u.id = wm.user_id
        WHERE wm.workspace_id = ?
        ORDER BY CASE wm.role WHEN 'agency_owner' THEN 0 WHEN 'chief_of_staff' THEN 1 WHEN 'sales' THEN 2 WHEN 'agency_operator' THEN 3 ELSE 4 END,
          u.display_name COLLATE NOCASE,u.email
      `, [actor.workspaceId]).map((row) => ({
        id: row.id, email: row.email, displayName: row.display_name, role: row.role, status: row.status,
      }));
    },

    listWorkspacePermissionGrants({ actor, userId }) {
      if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may inspect workspace permission grants.');
      const member = queryOne(getDatabase(), 'SELECT 1 FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?', [actor.workspaceId, userId]);
      if (!member) throw crmError(404, 'MEMBER_NOT_FOUND', 'Workspace member was not found.');
      return queryAll(getDatabase(), `
        SELECT id,permission_key,status,expires_at,reason,created_at,revoked_at,revoked_by_user_id
        FROM workspace_permission_grants WHERE workspace_id = ? AND subject_user_id = ?
        ORDER BY created_at DESC,id
      `, [actor.workspaceId, userId]).map((row) => ({
        id: row.id, userId, permission: row.permission_key, status: row.status,
        expiresAt: row.expires_at, reason: row.reason, createdAt: row.created_at,
        revokedAt: row.revoked_at, revokedByUserId: row.revoked_by_user_id,
      }));
    },

    listWorkspacePermissions(workspaceId, userId, now) {
      return queryAll(getDatabase(), `
        SELECT permission_key FROM workspace_permission_grants
        WHERE workspace_id = ? AND subject_user_id = ? AND status = 'active'
          AND (expires_at IS NULL OR expires_at > ?)
      `, [workspaceId, userId, now]).map((row) => row.permission_key);
    },

    getSessionByTokenHash(tokenHash) {
      return queryOne(getDatabase(), `
        SELECT s.id AS session_id, s.user_id, s.csrf_token_hash,
               s.security_generation, s.expires_at, s.revoked_at, s.last_seen_at,
               u.email, u.display_name, u.status AS user_status,
               wm.workspace_id, wm.role, wm.status AS membership_status,
               obs.security_generation_mirror, obs.pending_recovery_operation_id, w.status AS workspace_status
        FROM auth_sessions AS s
        INNER JOIN users AS u ON u.id = s.user_id
        INNER JOIN workspace_memberships AS wm ON wm.user_id = s.user_id
        INNER JOIN agency_workspaces AS w ON w.id = wm.workspace_id
        INNER JOIN owner_bootstrap_state AS obs ON obs.workspace_id = wm.workspace_id
        WHERE s.token_hash = ?
        ORDER BY CASE WHEN wm.role = 'agency_owner' THEN 0 ELSE 1 END
        LIMIT 1
      `, [tokenHash]);
    },

    createSession(session) {
      return withTransaction(getDatabase, persist, (database) => {
        database.run(`
          INSERT INTO auth_sessions (
            id,user_id,token_hash,csrf_token_hash,security_generation,
            created_at,expires_at,last_seen_at,version
          ) VALUES (?,?,?,?,?,?,?,?,1)
        `, [
          session.id, session.userId, session.tokenHash, session.csrfTokenHash,
          session.securityGeneration, session.createdAt, session.expiresAt, session.createdAt,
        ]);
        database.run(`
          INSERT INTO audit_events (
            id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,occurred_at
          ) VALUES (?,?,?,'human','auth.session_created','auth_session',?,?)
        `, [session.auditId, session.workspaceId, session.userId, session.id, session.createdAt]);
        return { id: session.id, expiresAt: session.expiresAt };
      });
    },

    touchSession(sessionId, at) {
      const database = getDatabase();
      database.run(`
        UPDATE auth_sessions SET last_seen_at = ?, version = version + 1
        WHERE id = ? AND revoked_at IS NULL
      `, [at, sessionId]);
    },

    revokeSession(tokenHash, at, auditId) {
      return withTransaction(getDatabase, persist, (database) => {
        const session = queryOne(database, 'SELECT id,user_id FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL', [tokenHash]);
        if (!session) return false;
        database.run('UPDATE auth_sessions SET revoked_at = ?, version = version + 1 WHERE id = ?', [at, session.id]);
        const membership = queryOne(database, 'SELECT workspace_id FROM workspace_memberships WHERE user_id = ? ORDER BY rowid LIMIT 1', [session.user_id]);
        if (membership) database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,occurred_at)
          VALUES (?,?,?,'human','auth.session_revoked','auth_session',?,?)
        `, [auditId, membership.workspace_id, session.user_id, session.id, at]);
        return true;
      });
    },

    recordAuthenticationFailure(workspaceId, at, auditId) {
      return withTransaction(getDatabase, persist, (database) => {
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_type,action,entity_type,occurred_at)
          VALUES (?,?,'system','auth.login_failed','authentication',?)
        `, [auditId, workspaceId, at]);
      });
    },

    listLeads({ workspaceId, actorId, role, permissions = [], status, limit = 25, afterCreatedAt, afterId }) {
      const visibleAll = role === 'agency_owner' || permissions.includes('lead.read.all');
      const clauses = ['workspace_id = ?'];
      const values = [workspaceId];
      if (!visibleAll) {
        if (!['sales','agency_operator'].includes(role)) return [];
        clauses.push('owner_user_id = ?');
        values.push(actorId);
      }
      if (status) {
        clauses.push('status = ?');
        values.push(status);
      }
      if (afterCreatedAt && afterId) {
        clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
        values.push(afterCreatedAt, afterCreatedAt, afterId);
      }
      values.push(Math.min(Math.max(Number(limit) || 25, 1), 100));
      return queryAll(getDatabase(), `
        SELECT * FROM leads WHERE ${clauses.join(' AND ')}
        ORDER BY created_at DESC, id DESC LIMIT ?
      `, values).map(mapLead);
    },

    getLead({ workspaceId, actorId, role, permissions = [], leadId }) {
      const visibleAll = role === 'agency_owner' || permissions.includes('lead.read.all');
      const clauses = ['workspace_id = ?', 'id = ?'];
      const values = [workspaceId, leadId];
      if (!visibleAll) {
        if (!['sales','agency_operator'].includes(role)) return null;
        clauses.push('owner_user_id = ?');
        values.push(actorId);
      }
      const row = queryOne(getDatabase(), `SELECT * FROM leads WHERE ${clauses.join(' AND ')}`, values);
      if (!row) return null;
      const contacts = queryAll(getDatabase(), `
        SELECT c.id,c.first_name,c.last_name,c.email,c.phone,c.job_title,
               lc.relationship_type,lc.is_primary
        FROM lead_contacts AS lc
        INNER JOIN contacts AS c ON c.workspace_id = lc.workspace_id AND c.id = lc.contact_id
        WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
        ORDER BY lc.is_primary DESC,c.last_name,c.first_name
      `, [workspaceId, leadId]).map((contact) => ({
        id: contact.id, firstName: contact.first_name, lastName: contact.last_name,
        email: contact.email, phone: contact.phone, jobTitle: contact.job_title,
        relationshipType: contact.relationship_type, isPrimary: Boolean(contact.is_primary),
      }));
      return { ...mapLead(row), contacts };
    },

    createLead({ actor, payload, idempotency, ids }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const normalizedCompanyName = payload.companyName.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const duplicateCandidates = queryAll(database, `
          SELECT id,'lead' AS type,company_name AS name,status
          FROM leads
          WHERE workspace_id = ? AND normalized_company_name = ? AND status <> 'disqualified'
          ORDER BY created_at DESC LIMIT 5
        `, [actor.workspaceId, normalizedCompanyName]);
        let contactId = null;
        if (payload.primaryContact?.email) {
          const normalizedEmail = payload.primaryContact.email.normalize('NFKC').trim().toLowerCase();
          const existingContact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND normalized_email = ?', [actor.workspaceId, normalizedEmail]);
          if (existingContact) {
            throw crmError(409, 'DUPLICATE_CONTACT', 'A contact with this email already exists in the workspace.', { contactId: existingContact.id });
          }
        }
        database.run(`
          INSERT INTO leads (
            id,workspace_id,company_name,normalized_company_name,source,status,owner_user_id,
            need_summary,next_follow_up_at,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,'new',?,?,?,?,?,?,1)
        `, [
          ids.leadId, actor.workspaceId, payload.companyName.trim(), normalizedCompanyName,
          payload.source, actor.actorId, payload.needSummary ?? null, payload.nextFollowUpAt ?? null,
          actor.actorId, idempotency.now, idempotency.now,
        ]);
        if (payload.primaryContact) {
          contactId = ids.contactId;
          const contact = payload.primaryContact;
          const normalizedEmail = contact.email ? contact.email.normalize('NFKC').trim().toLowerCase() : null;
          database.run(`
            INSERT INTO contacts (
              id,workspace_id,first_name,last_name,email,normalized_email,phone,normalized_phone,
              job_title,created_by_user_id,created_at,updated_at,version
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,1)
          `, [
            contactId, actor.workspaceId, contact.firstName.trim(), contact.lastName?.trim() || '',
            contact.email?.trim() || null, normalizedEmail, contact.phone?.trim() || null,
            null, contact.jobTitle?.trim() || null, actor.actorId, idempotency.now, idempotency.now,
          ]);
          database.run(`
            INSERT INTO lead_contacts (id,workspace_id,lead_id,contact_id,relationship_type,is_primary,created_at)
            VALUES (?,?,?,?, 'decision_maker',1,?)
          `, [ids.leadContactId, actor.workspaceId, ids.leadId, contactId, idempotency.now]);
        }
        const row = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.leadId]);
        const lead = mapLead(row);
        insertAudit(database, {
          id: ids.auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.created', entityType: 'lead', entityId: ids.leadId,
          after: lead, at: idempotency.now,
        });
        return { status: 201, body: { data: { lead, duplicateCandidates } } };
      });
    },

    updateLead({ actor, leadId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        if (lead.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The lead has changed since it was loaded.');
        if (lead.status === 'converted') throw crmError(409, 'LEAD_ALREADY_CONVERTED', 'A converted lead cannot be edited.');
        const companyName = changes.companyName ?? lead.company_name;
        const normalizedCompanyName = companyName.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const needSummary = Object.hasOwn(changes, 'needSummary') ? changes.needSummary : lead.need_summary;
        const nextFollowUpAt = Object.hasOwn(changes, 'nextFollowUpAt') ? changes.nextFollowUpAt : lead.next_follow_up_at;
        database.run(`
          UPDATE leads SET company_name = ?, normalized_company_name = ?, need_summary = ?,
            next_follow_up_at = ?, updated_at = ?, version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [companyName, normalizedCompanyName, needSummary, nextFollowUpAt, idempotency.now, actor.workspaceId, leadId, expectedVersion]);
        const updated = mapLead(queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]));
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.updated', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: updated, at: idempotency.now,
        });
        return { status: 200, body: { data: { lead: updated } } };
      });
    },

    transitionLead({ actor, leadId, expectedVersion, toStatus, reason, qualificationOutcome, disqualificationReason, nextFollowUpAt, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        if (lead.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The lead has changed since it was loaded.');
        const transitions = {
          new: ['qualifying','nurture','disqualified'],
          qualifying: ['qualified','nurture','disqualified'],
          qualified: ['nurture'],
          nurture: ['qualifying'],
          disqualified: [],
          converted: [],
        };
        if (!transitions[lead.status]?.includes(toStatus)) throw crmError(409, 'INVALID_LEAD_TRANSITION', 'This lead status transition is not allowed.');
        if (toStatus === 'qualified') {
          if (!qualificationOutcome?.trim()) throw crmError(422, 'QUALIFICATION_OUTCOME_REQUIRED', 'Qualification outcome is required.');
          const contactable = queryOne(database, `
            SELECT 1 FROM lead_contacts lc JOIN contacts c
              ON c.workspace_id = lc.workspace_id AND c.id = lc.contact_id
            WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
              AND (c.email IS NOT NULL OR c.phone IS NOT NULL) LIMIT 1
          `, [actor.workspaceId, leadId]);
          if (!contactable && !reason?.trim()) throw crmError(422, 'CONTACTABILITY_EXCEPTION_REQUIRED', 'A reason is required when qualifying a lead without a contactable contact.');
        }
        if (toStatus === 'disqualified' && !disqualificationReason?.trim()) throw crmError(422, 'DISQUALIFICATION_REASON_REQUIRED', 'A disqualification reason is required.');
        if (toStatus === 'nurture' && !nextFollowUpAt && !reason?.trim()) throw crmError(422, 'NURTURE_FOLLOW_UP_REQUIRED', 'A follow-up date or explicit no-follow-up reason is required.');
        database.run(`
          UPDATE leads SET status = ?, qualification_outcome = ?, disqualification_reason = ?,
            next_follow_up_at = ?, updated_at = ?, version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [
          toStatus,
          toStatus === 'qualified' ? qualificationOutcome.trim() : lead.qualification_outcome,
          toStatus === 'disqualified' ? disqualificationReason.trim() : lead.disqualification_reason,
          toStatus === 'nurture' ? (nextFollowUpAt ?? null) : lead.next_follow_up_at,
          idempotency.now, actor.workspaceId, leadId, expectedVersion,
        ]);
        const updated = mapLead(queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]));
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.status_changed', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: updated, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { lead: updated } } };
      });
    },

    convertLead({ actor, leadId, payload, idempotency, ids }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        const leadReadAll = actor.role === 'agency_owner' ? true : Boolean(queryOne(database, `
          SELECT 1 FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.read.all'
            AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, actor.actorId, idempotency.now]));
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId && !leadReadAll)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        const conversionGrant = actor.role === 'agency_owner' ? true : Boolean(queryOne(database, `
          SELECT 1 FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.convert'
            AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, actor.actorId, idempotency.now]));
        const canConvert = actor.role === 'agency_owner'
          || (['sales','agency_operator'].includes(actor.role) && conversionGrant);
        if (!canConvert) throw crmError(403, 'LEAD_CONVERSION_FORBIDDEN', 'The actor does not have lead.convert permission.');
        if (lead.status !== 'qualified') throw crmError(422, 'LEAD_NOT_QUALIFIED', 'Only a qualified lead can be converted.');
        const normalizedName = payload.client.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const clientCandidates = queryAll(database, `
          SELECT id,name,website_host FROM clients
          WHERE workspace_id = ? AND normalized_name = ? AND status = 'active'
          ORDER BY created_at DESC LIMIT 10
        `, [actor.workspaceId, normalizedName]);
        let client;
        if (payload.matchExistingClientId) {
          if (actor.role !== 'agency_owner') throw crmError(403, 'EXISTING_CLIENT_MATCH_OWNER_ONLY', 'Only the Agency Owner may confirm an existing-client match.');
          client = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ? AND status = \'active\'', [actor.workspaceId, payload.matchExistingClientId]);
          if (!client || !clientCandidates.some((candidate) => candidate.id === client.id)) {
            throw crmError(409, 'CLIENT_MATCH_NOT_VERIFIED', 'The selected client is not a verified duplicate candidate.');
          }
        } else {
          if (clientCandidates.length) throw crmError(409, 'DUPLICATE_CLIENT_REVIEW_REQUIRED', 'An existing client candidate must be reviewed before conversion.', { candidates: clientCandidates });
          database.run(`
            INSERT INTO clients (id,workspace_id,name,normalized_name,website_host,status,created_by_user_id,created_at,updated_at,version)
            VALUES (?,?,?,?,?,'active',?,?,?,1)
          `, [ids.clientId, actor.workspaceId, payload.client.name.trim(), normalizedName, payload.websiteHost ?? null, actor.actorId, idempotency.now, idempotency.now]);
          client = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.clientId]);
        }

        const leadContacts = queryAll(database, `
          SELECT lc.contact_id,lc.is_primary FROM lead_contacts lc
          WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
          ORDER BY lc.is_primary DESC
        `, [actor.workspaceId, leadId]);
        let hasPrimary = Boolean(queryOne(database, 'SELECT 1 FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND valid_to IS NULL AND is_primary = 1', [actor.workspaceId, client.id]));
        for (const link of leadContacts) {
          const existing = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, client.id, link.contact_id]);
          if (existing) continue;
          const primary = Boolean(link.is_primary) && !hasPrimary;
          if (primary) hasPrimary = true;
          database.run(`
            INSERT INTO client_contacts (id,workspace_id,client_id,contact_id,is_primary,valid_from,created_at)
            VALUES (?,?,?,?,?,?,?)
          `, [randomUUID(), actor.workspaceId, client.id, link.contact_id, primary ? 1 : 0, idempotency.now, idempotency.now]);
        }

        database.run(`
          UPDATE leads SET status = 'converted',converted_client_id = ?,converted_at = ?,
            converted_by_user_id = ?,updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND status = 'qualified'
        `, [client.id, idempotency.now, actor.actorId, idempotency.now, actor.workspaceId, leadId]);

        let opportunity = null;
        if (payload.createInitialOpportunity) {
          database.run(`
            INSERT INTO opportunities (
              id,workspace_id,lead_id,client_id,name,stage_key,amount_minor,currency,
              expected_close_date,owner_user_id,created_by_user_id,created_at,updated_at,version
            ) VALUES (?,?,NULL,?,?,'discovery',?,?,?,?,?,?,?,1)
          `, [
            ids.opportunityId, actor.workspaceId, client.id, payload.opportunity.name.trim(),
            payload.opportunity.amountMinor ?? null, payload.opportunity.currency ?? null,
            payload.opportunity.expectedCloseDate ?? null, actor.actorId, actor.actorId,
            idempotency.now, idempotency.now,
          ]);
          database.run(`
            INSERT INTO opportunity_stage_history (id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at)
            VALUES (?,?,?,NULL,'discovery',?,?,?)
          `, [ids.stageHistoryId, actor.workspaceId, ids.opportunityId, actor.actorId, payload.reason.trim(), idempotency.now]);
          opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.opportunityId]);
        }

        const convertedLead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        const mappedLead = mapLead(convertedLead);
        const mappedClient = {
          id: client.id, name: client.name, websiteHost: client.website_host,
          status: client.status, createdAt: client.created_at,
        };
        insertAudit(database, {
          id: ids.auditLeadAuditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.converted', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: mappedLead, reason: payload.reason, at: idempotency.now,
        });
        if (!payload.matchExistingClientId) insertAudit(database, {
          id: ids.auditClientAuditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.created_from_lead', entityType: 'client', entityId: client.id,
          after: mappedClient, reason: payload.reason, at: idempotency.now,
        });
        if (opportunity) insertAudit(database, {
          id: ids.auditOpportunityAuditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.created', entityType: 'opportunity', entityId: opportunity.id,
          after: { id: opportunity.id, name: opportunity.name, stage: opportunity.stage_key },
          reason: payload.reason, at: idempotency.now,
        });
        database.run(`
          INSERT INTO outbox_events (id,workspace_id,event_type,aggregate_type,aggregate_id,payload_json,created_at)
          VALUES (?,?, 'lead.converted','lead',?,?,?)
        `, [ids.outboxId, actor.workspaceId, leadId, JSON.stringify({ leadId, clientId: client.id, opportunityId: opportunity?.id ?? null }), idempotency.now]);
        return {
          status: 200,
          body: { data: { lead: mappedLead, client: mappedClient, opportunity: opportunity ? {
            id: opportunity.id, name: opportunity.name, stageKey: opportunity.stage_key,
            amountMinor: opportunity.amount_minor, currency: opportunity.currency,
            expectedCloseDate: opportunity.expected_close_date,
          } : null } },
        };
      });
    },

    duplicateCheckLead({ actor, leadId }) {
      const lead = queryOne(getDatabase(), 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
      if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId && !actor.permissions.includes('lead.read.all'))) {
        throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
      }
      const normalizedName = lead.normalized_company_name;
      const clients = queryAll(getDatabase(), `
        SELECT id,name,status,website_host FROM clients
        WHERE workspace_id = ? AND normalized_name = ? AND status = 'active'
        ORDER BY created_at DESC LIMIT 10
      `, [actor.workspaceId, normalizedName]);
      const linkedContacts = queryAll(getDatabase(), `
        SELECT c.id,c.first_name,c.last_name,c.normalized_email,c.normalized_phone
        FROM lead_contacts lc JOIN contacts c
          ON c.workspace_id = lc.workspace_id AND c.id = lc.contact_id
        WHERE lc.workspace_id = ? AND lc.lead_id = ? AND lc.ended_at IS NULL
      `, [actor.workspaceId, leadId]);
      const contactMatches = [];
      for (const contact of linkedContacts) {
        if (contact.normalized_email) {
          const matches = queryAll(getDatabase(), `
            SELECT id,first_name,last_name,email FROM contacts
            WHERE workspace_id = ? AND normalized_email = ? AND id <> ? LIMIT 5
          `, [actor.workspaceId, contact.normalized_email, contact.id]);
          contactMatches.push(...matches.map((match) => ({ type: 'contact_email', contactId: match.id, name: [match.first_name,match.last_name].filter(Boolean).join(' '), email: match.email })));
        }
        if (contact.normalized_phone) {
          const matches = queryAll(getDatabase(), `
            SELECT id,first_name,last_name,phone FROM contacts
            WHERE workspace_id = ? AND normalized_phone = ? AND id <> ? LIMIT 5
          `, [actor.workspaceId, contact.normalized_phone, contact.id]);
          contactMatches.push(...matches.map((match) => ({ type: 'contact_phone', contactId: match.id, name: [match.first_name,match.last_name].filter(Boolean).join(' '), phone: match.phone })));
        }
      }
      return { leadId, clientCandidates: clients, contactCandidates: contactMatches };
    },

    linkLeadContact({ actor, leadId, contactId, relationshipType, isPrimary, idempotency, auditId, relationshipId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        const contact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND id = ?', [actor.workspaceId, contactId]);
        if (!contact) throw crmError(404, 'CONTACT_NOT_FOUND', 'Contact was not found.');
        const existing = queryOne(database, 'SELECT id FROM lead_contacts WHERE workspace_id = ? AND lead_id = ? AND contact_id = ? AND ended_at IS NULL', [actor.workspaceId, leadId, contactId]);
        if (existing) throw crmError(409, 'LEAD_CONTACT_ALREADY_LINKED', 'This contact is already linked to the lead.');
        if (isPrimary) database.run('UPDATE lead_contacts SET is_primary = 0, version = version + 1 WHERE workspace_id = ? AND lead_id = ? AND ended_at IS NULL', [actor.workspaceId, leadId]);
        database.run(`
          INSERT INTO lead_contacts (id,workspace_id,lead_id,contact_id,relationship_type,is_primary,created_at)
          VALUES (?,?,?,?,?,?,?)
        `, [relationshipId, actor.workspaceId, leadId, contactId, relationshipType, isPrimary ? 1 : 0, idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.contact_linked', entityType: 'lead', entityId: leadId,
          after: { contactId, relationshipType, isPrimary: Boolean(isPrimary) }, at: idempotency.now,
        });
        return { status: 201, body: { data: { relationshipId, leadId, contactId, relationshipType, isPrimary: Boolean(isPrimary) } } };
      });
    },

    unlinkLeadContact({ actor, leadId, contactId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) {
          throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        }
        const link = queryOne(database, 'SELECT * FROM lead_contacts WHERE workspace_id = ? AND lead_id = ? AND contact_id = ? AND ended_at IS NULL', [actor.workspaceId, leadId, contactId]);
        if (!link) throw crmError(404, 'LEAD_CONTACT_NOT_FOUND', 'The active lead/contact relationship was not found.');
        database.run(`
          UPDATE lead_contacts SET ended_at = ?,ended_by_user_id = ?,is_primary = 0,version = version + 1
          WHERE id = ? AND ended_at IS NULL
        `, [idempotency.now, actor.actorId, link.id]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.contact_unlinked', entityType: 'lead', entityId: leadId,
          before: { contactId, relationshipType: link.relationship_type, isPrimary: Boolean(link.is_primary) },
          reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { leadId, contactId, endedAt: idempotency.now } } };
      });
    },

    assignLead({ actor, leadId, assigneeUserId, reason, expectedVersion, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may reassign leads.');
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        if (lead.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The lead has changed since it was loaded.');
        const assignee = queryOne(database, `
          SELECT user_id FROM workspace_memberships
          WHERE workspace_id = ? AND user_id = ? AND status = 'active'
            AND role IN ('sales','agency_operator')
        `, [actor.workspaceId, assigneeUserId]);
        if (!assignee) throw crmError(404, 'ASSIGNEE_NOT_FOUND', 'The assignee is not an active Sales or Operator member.');
        database.run('UPDATE leads SET owner_user_id = ?, updated_at = ?, version = version + 1 WHERE workspace_id = ? AND id = ?', [
          assigneeUserId, idempotency.now, actor.workspaceId, leadId,
        ]);
        const updated = mapLead(queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]));
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'lead.assigned', entityType: 'lead', entityId: leadId,
          before: mapLead(lead), after: updated, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { lead: updated } } };
      });
    },

    listAuditEvents({ actor, entityType, entityId, limit = 100 }) {
      if (!['agency_owner','sales','agency_operator'].includes(actor.role)) {
        throw crmError(403, 'AUDIT_ACCESS_FORBIDDEN', 'This membership cannot inspect workspace audit events.');
      }
      const clauses = ['workspace_id = ?'];
      const values = [actor.workspaceId];
      if (actor.role !== 'agency_owner') {
        clauses.push('actor_user_id = ?');
        values.push(actor.actorId);
      }
      if (entityType) { clauses.push('entity_type = ?'); values.push(entityType); }
      if (entityId) { clauses.push('entity_id = ?'); values.push(entityId); }
      values.push(Math.min(Math.max(Number(limit) || 100, 1), 100));
      return queryAll(getDatabase(), `
        SELECT id,actor_user_id,actor_type,action,entity_type,entity_id,
          before_json,after_json,reason,correlation_id,occurred_at
        FROM audit_events
        WHERE ${clauses.join(' AND ')}
        ORDER BY occurred_at DESC,id DESC LIMIT ?
      `, values).map((row) => ({
        id: row.id, actorUserId: row.actor_user_id, actorType: row.actor_type,
        action: row.action, entityType: row.entity_type, entityId: row.entity_id,
        before: actor.role === 'agency_owner' && row.before_json ? JSON.parse(row.before_json) : null,
        after: actor.role === 'agency_owner' && row.after_json ? JSON.parse(row.after_json) : null,
        reason: row.reason, correlationId: row.correlation_id, occurredAt: row.occurred_at,
      }));
    },

    createOpportunity({ actor, payload, idempotency, ids }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (!['agency_owner','sales','agency_operator'].includes(actor.role)) {
          throw crmError(403, 'OPPORTUNITY_CREATE_FORBIDDEN', 'This membership cannot create opportunities.');
        }
        const hasLead = typeof payload.leadId === 'string';
        const hasClient = typeof payload.clientId === 'string';
        if (hasLead === hasClient) throw crmError(400, 'INVALID_OPPORTUNITY_PARENT', 'Exactly one Lead or Client parent is required.');
        if (!['qualification','discovery'].includes(payload.stageKey)) {
          throw crmError(400, 'INVALID_INITIAL_STAGE', 'An opportunity must start in qualification or discovery.');
        }
        if ((payload.amountMinor === null) !== (payload.currency === null)) {
          throw crmError(422, 'INVALID_AMOUNT_CURRENCY', 'Amount and currency must be supplied or cleared together.');
        }
        let lead = null;
        let client = null;
        if (hasLead) {
          lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, payload.leadId]);
          const leadReadAll = actor.role === 'agency_owner' || Boolean(queryOne(database, `
            SELECT 1 FROM workspace_permission_grants
            WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.read.all'
              AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
          `, [actor.workspaceId, actor.actorId, idempotency.now]));
          if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId && !leadReadAll)) {
            throw crmError(404, 'LEAD_NOT_FOUND', 'The Lead was not found.');
          }
          if (lead.status !== 'qualified') {
            throw crmError(422, 'LEAD_NOT_QUALIFIED', 'An opportunity can be created only from a qualified Lead.');
          }
        } else {
          client = queryOne(database, `
            SELECT * FROM clients WHERE workspace_id = ? AND id = ? AND status = 'active'
          `, [actor.workspaceId, payload.clientId]);
          if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'The Client was not found.');
          if (actor.role !== 'agency_owner') {
            throw crmError(403, 'CLIENT_OPPORTUNITY_CREATE_OWNER_ONLY', 'Only the Agency Owner may create an opportunity directly for an existing Client.');
          }
        }

        database.run(`
          INSERT INTO opportunities (
            id,workspace_id,lead_id,client_id,name,stage_key,amount_minor,currency,
            expected_close_date,owner_user_id,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)
        `, [
          ids.opportunityId, actor.workspaceId, payload.leadId ?? null, payload.clientId ?? null,
          payload.name.trim(), payload.stageKey, payload.amountMinor, payload.currency,
          payload.expectedCloseDate, actor.actorId, actor.actorId, idempotency.now, idempotency.now,
        ]);
        database.run(`
          INSERT INTO opportunity_stage_history (
            id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at
          ) VALUES (?,?,?,NULL,?,?,?,?)
        `, [ids.historyId, actor.workspaceId, ids.opportunityId, payload.stageKey, actor.actorId, payload.reason.trim(), idempotency.now]);
        const created = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, ids.opportunityId]);
        const mapped = {
          id: created.id, leadId: created.lead_id, clientId: created.client_id,
          name: created.name, stageKey: created.stage_key, amountMinor: created.amount_minor,
          currency: created.currency, expectedCloseDate: created.expected_close_date,
          ownerUserId: created.owner_user_id, createdAt: created.created_at,
          updatedAt: created.updated_at, version: created.version,
        };
        insertAudit(database, {
          id: ids.auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.created', entityType: 'opportunity', entityId: ids.opportunityId,
          after: mapped, reason: payload.reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { opportunity: mapped } } };
      });
    },

    createOpportunityFromLead({ actor, leadId, name, reason, idempotency, opportunityId, historyId, auditId, outboxId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const lead = queryOne(database, 'SELECT * FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        if (lead.status !== 'qualified') throw crmError(409, 'LEAD_NOT_QUALIFIED', 'Only a qualified Lead can create an Opportunity.');
        if (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        database.run(`
          INSERT INTO opportunities (
            id,workspace_id,lead_id,client_id,name,stage_key,amount_minor,currency,
            expected_close_date,owner_user_id,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,NULL,?,'discovery',NULL,NULL,NULL,?,?,?,?,1)
        `, [opportunityId, actor.workspaceId, leadId, name.trim(), actor.actorId, actor.actorId, idempotency.now, idempotency.now]);
        database.run(`
          INSERT INTO opportunity_stage_history (id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at)
          VALUES (?,?,?,NULL,'discovery',?,?,?)
        `, [historyId, actor.workspaceId, opportunityId, actor.actorId, reason.trim(), idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.created', entityType: 'opportunity', entityId: opportunityId,
          after: { id: opportunityId, leadId, name: name.trim(), stageKey: 'discovery' },
          reason, at: idempotency.now,
        });
        database.run(`
          INSERT INTO outbox_events (id,workspace_id,event_type,aggregate_type,aggregate_id,payload_json,created_at)
          VALUES (?,?, 'opportunity.created','opportunity',?,?,?)
        `, [outboxId, actor.workspaceId, opportunityId, JSON.stringify({ opportunityId, leadId }), idempotency.now]);
        return { status: 201, body: { data: { opportunity: {
          id: opportunityId, leadId, clientId: null, name: name.trim(), stageKey: 'discovery',
          amountMinor: null, currency: null, expectedCloseDate: null,
          ownerUserId: actor.actorId, createdAt: idempotency.now, updatedAt: idempotency.now, version: 1,
        } } } };
      });
    },

    listOpportunities({ actor, clientId, stageKey, limit = 100 }) {
      const clauses = ['o.workspace_id = ?'];
      const values = [actor.workspaceId];
      if (clientId) { clauses.push('o.client_id = ?'); values.push(clientId); }
      if (stageKey) { clauses.push('o.stage_key = ?'); values.push(stageKey); }
      if (actor.role !== 'agency_owner') {
        const now = new Date().toISOString();
        clauses.push(`(
          o.owner_user_id = ?
          OR EXISTS (SELECT 1 FROM client_access_grants g WHERE g.workspace_id = o.workspace_id
            AND g.client_id = o.client_id AND g.subject_user_id = ? AND g.scope_key = 'opportunity.read'
            AND g.status = 'active' AND (g.starts_at IS NULL OR g.starts_at <= ?)
            AND (g.expires_at IS NULL OR g.expires_at > ?))
        )`);
        values.push(actor.actorId, actor.actorId, now, now);
      }
      values.push(Math.min(Math.max(Number(limit) || 100, 1), 100));
      return queryAll(getDatabase(), `
        SELECT o.*,c.name AS client_name,l.company_name AS lead_company_name
        FROM opportunities o
        LEFT JOIN clients c ON c.workspace_id = o.workspace_id AND c.id = o.client_id
        LEFT JOIN leads l ON l.workspace_id = o.workspace_id AND l.id = o.lead_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY CASE o.stage_key WHEN 'qualification' THEN 10 WHEN 'discovery' THEN 20 WHEN 'proposal' THEN 30 WHEN 'negotiation' THEN 40 WHEN 'won' THEN 50 ELSE 60 END,
          o.updated_at DESC,o.id DESC LIMIT ?
      `, values).map((row) => ({
        id: row.id, leadId: row.lead_id, clientId: row.client_id,
        clientName: row.client_name, leadCompanyName: row.lead_company_name,
        name: row.name, stageKey: row.stage_key, amountMinor: row.amount_minor,
        currency: row.currency, expectedCloseDate: row.expected_close_date,
        ownerUserId: row.owner_user_id, closedReason: row.closed_reason,
        createdAt: row.created_at, updatedAt: row.updated_at, version: row.version,
      }));
    },

    getOpportunity({ actor, opportunityId }) {
      const opportunity = queryOne(getDatabase(), `
        SELECT o.*,c.name AS client_name,l.company_name AS lead_company_name
        FROM opportunities o
        LEFT JOIN clients c ON c.workspace_id = o.workspace_id AND c.id = o.client_id
        LEFT JOIN leads l ON l.workspace_id = o.workspace_id AND l.id = o.lead_id
        WHERE o.workspace_id = ? AND o.id = ?
      `, [actor.workspaceId, opportunityId]);
      if (!opportunity) return null;
      if (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId
        && !(opportunity.client_id && hasClientGrant(getDatabase(), actor.workspaceId, opportunity.client_id, actor.actorId, ['opportunity.read'], new Date().toISOString()))) return null;
      const history = queryAll(getDatabase(), `
        SELECT id,from_stage,to_stage,actor_user_id,reason,occurred_at
        FROM opportunity_stage_history WHERE workspace_id = ? AND opportunity_id = ?
        ORDER BY occurred_at,id
      `, [actor.workspaceId, opportunityId]).map((row) => ({
        id: row.id, fromStage: row.from_stage, toStage: row.to_stage,
        actorUserId: row.actor_user_id, reason: row.reason, occurredAt: row.occurred_at,
      }));
      return {
        id: opportunity.id, leadId: opportunity.lead_id, clientId: opportunity.client_id,
        clientName: opportunity.client_name, leadCompanyName: opportunity.lead_company_name,
        name: opportunity.name, stageKey: opportunity.stage_key, amountMinor: opportunity.amount_minor,
        currency: opportunity.currency, expectedCloseDate: opportunity.expected_close_date,
        ownerUserId: opportunity.owner_user_id, closedReason: opportunity.closed_reason,
        createdAt: opportunity.created_at, updatedAt: opportunity.updated_at,
        version: opportunity.version, history,
      };
    },

    updateOpportunity({ actor, opportunityId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        if (!opportunity) throw crmError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity was not found.');
        if (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId) throw crmError(403, 'OPPORTUNITY_UPDATE_FORBIDDEN', 'Only the opportunity owner or Agency Owner may update it.');
        if (opportunity.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The opportunity has changed since it was loaded.');
        if (['won','lost'].includes(opportunity.stage_key)) throw crmError(409, 'OPPORTUNITY_CLOSED', 'A closed opportunity cannot be edited.');
        const name = changes.name ?? opportunity.name;
        const amountMinor = Object.hasOwn(changes, 'amountMinor') ? changes.amountMinor : opportunity.amount_minor;
        const currency = Object.hasOwn(changes, 'currency') ? changes.currency : opportunity.currency;
        const expectedCloseDate = Object.hasOwn(changes, 'expectedCloseDate') ? changes.expectedCloseDate : opportunity.expected_close_date;
        if ((amountMinor === null) !== (currency === null)) throw crmError(422, 'INVALID_AMOUNT_CURRENCY', 'Amount and currency must be supplied or cleared together.');
        database.run(`
          UPDATE opportunities SET name = ?,amount_minor = ?,currency = ?,expected_close_date = ?,
            updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [name, amountMinor, currency, expectedCloseDate, idempotency.now, actor.workspaceId, opportunityId, expectedVersion]);
        const updated = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.updated', entityType: 'opportunity', entityId: opportunityId,
          before: { name: opportunity.name, amountMinor: opportunity.amount_minor, currency: opportunity.currency, expectedCloseDate: opportunity.expected_close_date, version: opportunity.version },
          after: { name, amountMinor, currency, expectedCloseDate, version: updated.version }, at: idempotency.now,
        });
        return { status: 200, body: { data: { opportunity: {
          id: updated.id, name: updated.name, amountMinor: updated.amount_minor, currency: updated.currency,
          expectedCloseDate: updated.expected_close_date, version: updated.version,
        } } } };
      });
    },

    transitionOpportunity({ actor, opportunityId, expectedVersion, toStage, reason, idempotency, historyId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        if (!opportunity) throw crmError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity was not found.');
        if (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId) throw crmError(403, 'OPPORTUNITY_TRANSITION_FORBIDDEN', 'Only the opportunity owner or Agency Owner may transition it.');
        if (opportunity.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The opportunity has changed since it was loaded.');
        if (opportunity.stage_key === toStage) throw crmError(409, 'OPPORTUNITY_STAGE_UNCHANGED', 'The opportunity is already in the requested stage.');
        if (toStage === 'won' && actor.role !== 'agency_owner') throw crmError(403, 'OWNER_APPROVAL_REQUIRED', 'Only the Agency Owner may confirm a won commercial outcome.');
        if (['won','lost'].includes(opportunity.stage_key) && actor.role !== 'agency_owner') throw crmError(403, 'OWNER_REOPEN_REQUIRED', 'Only the Agency Owner may reopen a closed opportunity.');
        const closedReason = ['won','lost'].includes(toStage) ? reason.trim() : null;
        database.run(`
          UPDATE opportunities SET stage_key = ?,closed_reason = ?,updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [toStage, closedReason, idempotency.now, actor.workspaceId, opportunityId, expectedVersion]);
        database.run(`
          INSERT INTO opportunity_stage_history (id,workspace_id,opportunity_id,from_stage,to_stage,actor_user_id,reason,occurred_at)
          VALUES (?,?,?,?,?,?,?,?)
        `, [historyId, actor.workspaceId, opportunityId, opportunity.stage_key, toStage, actor.actorId, reason.trim(), idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'opportunity.stage_changed', entityType: 'opportunity', entityId: opportunityId,
          before: { stageKey: opportunity.stage_key, version: opportunity.version },
          after: { stageKey: toStage, version: opportunity.version + 1 }, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { opportunityId, fromStage: opportunity.stage_key, toStage, version: opportunity.version + 1 } } };
      });
    },

    listActivities({ actor, leadId, clientId, opportunityId, contactId, contextClientId, limit = 100 }) {
      const now = new Date().toISOString();
      const clauses = ['a.workspace_id = ?'];
      const values = [actor.workspaceId];
      if (leadId) { clauses.push('a.lead_id = ?'); values.push(leadId); }
      if (clientId) { clauses.push('a.client_id = ?'); values.push(clientId); }
      if (opportunityId) { clauses.push('a.opportunity_id = ?'); values.push(opportunityId); }
      if (contactId) { clauses.push('a.contact_id = ?'); values.push(contactId); }
      if (contextClientId) { clauses.push('a.context_client_id = ?'); values.push(contextClientId); }
      clauses.push("(a.contact_id IS NULL OR EXISTS (SELECT 1 FROM client_contacts cc WHERE cc.workspace_id = a.workspace_id AND cc.client_id = a.context_client_id AND cc.contact_id = a.contact_id AND cc.valid_to IS NULL))");
      if (actor.role !== 'agency_owner') {
        clauses.push(`(
          EXISTS (SELECT 1 FROM leads l WHERE l.workspace_id = a.workspace_id AND l.id = a.lead_id
            AND (l.owner_user_id = ? OR EXISTS (SELECT 1 FROM workspace_permission_grants g WHERE g.workspace_id = a.workspace_id
              AND g.subject_user_id = ? AND g.permission_key = 'lead.read.all' AND g.status = 'active'
              AND (g.expires_at IS NULL OR g.expires_at > ?))))
          OR EXISTS (SELECT 1 FROM opportunities o WHERE o.workspace_id = a.workspace_id AND o.id = a.opportunity_id AND o.owner_user_id = ?)
          OR (a.client_id IS NOT NULL AND EXISTS (SELECT 1 FROM client_access_grants g WHERE g.workspace_id = a.workspace_id
            AND g.client_id = a.client_id AND g.subject_user_id = ? AND g.status = 'active'
            AND g.scope_key IN ('client.read','activity.read')
            AND (g.starts_at IS NULL OR g.starts_at <= ?) AND (g.expires_at IS NULL OR g.expires_at > ?)
            AND EXISTS (SELECT 1 FROM client_contacts cc WHERE cc.workspace_id = a.workspace_id AND cc.client_id = a.context_client_id AND cc.contact_id = a.contact_id AND cc.valid_to IS NULL)))
          OR (a.contact_id IS NOT NULL AND EXISTS (SELECT 1 FROM client_access_grants g WHERE g.workspace_id = a.workspace_id
            AND g.client_id = a.context_client_id AND g.subject_user_id = ? AND g.status = 'active'
            AND g.scope_key IN ('client.read','activity.read')
            AND (g.starts_at IS NULL OR g.starts_at <= ?) AND (g.expires_at IS NULL OR g.expires_at > ?)))
        )`);
        values.push(actor.actorId, actor.actorId, now, actor.actorId, actor.actorId, now, now, actor.actorId, now, now);
      }
      values.push(Math.min(Math.max(Number(limit) || 100, 1), 100));
      return queryAll(getDatabase(), `
        SELECT a.* FROM activities a WHERE ${clauses.join(' AND ')}
        ORDER BY a.created_at DESC,a.id DESC LIMIT ?
      `, values).map((row) => ({
        id: row.id, leadId: row.lead_id, clientId: row.client_id, contactId: row.contact_id,
        contextClientId: row.context_client_id, opportunityId: row.opportunity_id,
        type: row.type, summary: row.summary, dueAt: row.due_at,
        completedAt: row.completed_at, completedByUserId: row.completed_by_user_id,
        createdByUserId: row.created_by_user_id, createdAt: row.created_at,
        updatedAt: row.updated_at, version: row.version,
      }));
    },

    getActivity({ actor, activityId }) {
      const database = getDatabase();
      const row = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
      if (!row || (row.contact_id && !hasCurrentClientContact(database, actor.workspaceId, row.context_client_id, row.contact_id))) return null;
      if (actor.role !== 'agency_owner') {
        const now = new Date().toISOString();
        let visible = false;
        if (row.lead_id) {
          const lead = queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, row.lead_id]);
          visible = Boolean(lead && (lead.owner_user_id === actor.actorId || queryOne(database, `
            SELECT 1 FROM workspace_permission_grants WHERE workspace_id = ? AND subject_user_id = ?
              AND permission_key = 'lead.read.all' AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
          `, [actor.workspaceId, actor.actorId, now])));
        } else if (row.opportunity_id) {
          const opportunity = queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, row.opportunity_id]);
          visible = Boolean(opportunity && opportunity.owner_user_id === actor.actorId);
        } else if (row.client_id) {
          visible = hasClientGrant(database, actor.workspaceId, row.client_id, actor.actorId, ['client.read','activity.read'], now);
        } else if (row.contact_id) {
          visible = hasCurrentClientContact(database, actor.workspaceId, row.context_client_id, row.contact_id)
            && hasClientGrant(database, actor.workspaceId, row.context_client_id, actor.actorId, ['client.read','activity.read'], now);
        }
        if (!visible) return null;
      }
      return {
        id: row.id, leadId: row.lead_id, clientId: row.client_id, contactId: row.contact_id,
        contextClientId: row.context_client_id, opportunityId: row.opportunity_id,
        type: row.type, summary: row.summary, dueAt: row.due_at,
        completedAt: row.completed_at, completedByUserId: row.completed_by_user_id,
        createdByUserId: row.created_by_user_id, createdAt: row.created_at,
        updatedAt: row.updated_at, version: row.version,
      };
    },

    createActivity({ actor, parent, type, summary, dueAt, reason, idempotency, activityId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (parent.type === 'lead') {
          const lead = queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          if (!lead || (actor.role !== 'agency_owner' && lead.owner_user_id !== actor.actorId)) throw crmError(404, 'LEAD_NOT_FOUND', 'Lead was not found.');
        } else if (parent.type === 'client') {
          const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'Client was not found.');
          if (actor.role !== 'agency_owner' && !hasClientGrant(database, actor.workspaceId, parent.id, actor.actorId, ['activity.create'], idempotency.now)) {
            throw crmError(403, 'ACTIVITY_CREATE_FORBIDDEN', 'The actor does not have activity.create scope for this client.');
          }
        } else if (parent.type === 'contact') {
          const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.clientId]);
          const contact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          const relationship = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, parent.clientId, parent.id]);
          if (!client || !contact || !relationship) throw crmError(404, 'CONTACT_RELATIONSHIP_NOT_FOUND', 'The contact/client relationship was not found.');
          if (actor.role !== 'agency_owner' && !hasClientGrant(database, actor.workspaceId, parent.clientId, actor.actorId, ['activity.create'], idempotency.now)) {
            throw crmError(403, 'ACTIVITY_CREATE_FORBIDDEN', 'The actor does not have activity.create scope for this client.');
          }
        } else if (parent.type === 'opportunity') {
          const opportunity = queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, parent.id]);
          if (!opportunity || (actor.role !== 'agency_owner' && opportunity.owner_user_id !== actor.actorId)) throw crmError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity was not found.');
        } else {
          throw crmError(400, 'INVALID_ACTIVITY_PARENT', 'Exactly one supported Activity parent is required.');
        }
        database.run(`
          INSERT INTO activities (
            id,workspace_id,lead_id,client_id,contact_id,context_client_id,opportunity_id,
            type,summary,due_at,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)
        `, [
          activityId, actor.workspaceId, parent.type === 'lead' ? parent.id : null,
          parent.type === 'client' ? parent.id : null, parent.type === 'contact' ? parent.id : null,
          parent.type === 'contact' ? parent.clientId : null, parent.type === 'opportunity' ? parent.id : null,
          type, summary.trim(), dueAt ?? null, actor.actorId, idempotency.now, idempotency.now,
        ]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'activity.created', entityType: 'activity', entityId: activityId,
          after: { id: activityId, parent, type, summary: summary.trim(), dueAt: dueAt ?? null }, reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { activity: {
          id: activityId, parent, type, summary: summary.trim(), dueAt: dueAt ?? null,
          completedAt: null, createdByUserId: actor.actorId, createdAt: idempotency.now, version: 1,
        } } } };
      });
    },

    updateActivity({ actor, activityId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const activity = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        if (!activity || (activity.contact_id && !hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id))) throw crmError(404, 'ACTIVITY_NOT_FOUND', 'Activity was not found.');
        if (activity.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The activity has changed since it was loaded.');
        const canUpdate = actor.role === 'agency_owner'
          || (activity.created_by_user_id === actor.actorId && (
            (activity.lead_id && queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId)
            || (activity.opportunity_id && queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId)
            || (activity.client_id && hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.update_own'], idempotency.now))
            || (activity.contact_id && hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id) && hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.update_own'], idempotency.now))
          ));
        if (!canUpdate) throw crmError(403, 'ACTIVITY_UPDATE_FORBIDDEN', 'The actor cannot update this Activity.');
        if (activity.completed_at) throw crmError(409, 'ACTIVITY_ALREADY_COMPLETED', 'A completed Activity cannot be edited.');
        const type = Object.hasOwn(changes, 'type') ? changes.type : activity.type;
        const summary = Object.hasOwn(changes, 'summary') ? changes.summary.trim() : activity.summary;
        const dueAt = Object.hasOwn(changes, 'dueAt') ? changes.dueAt : activity.due_at;
        database.run('UPDATE activities SET type = ?,summary = ?,due_at = ?,updated_at = ?,version = version + 1 WHERE workspace_id = ? AND id = ? AND version = ?', [
          type, summary, dueAt, idempotency.now, actor.workspaceId, activityId, expectedVersion,
        ]);
        const updated = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'activity.updated', entityType: 'activity', entityId: activityId,
          before: { type: activity.type, summary: activity.summary, dueAt: activity.due_at, version: activity.version },
          after: { type, summary, dueAt, version: updated.version }, at: idempotency.now,
        });
        return { status: 200, body: { data: { activity: {
          id: updated.id, type: updated.type, summary: updated.summary, dueAt: updated.due_at, version: updated.version,
        } } } };
      });
    },

    completeActivity({ actor, activityId, idempotency, auditId, reason }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const activity = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        if (!activity || (activity.contact_id && !hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id))) throw crmError(404, 'ACTIVITY_NOT_FOUND', 'Activity was not found.');
        if (activity.completed_at) return { status: 200, body: { data: { activityId, completedAt: activity.completed_at, completedByUserId: activity.completed_by_user_id } } };
        const canComplete = actor.role === 'agency_owner'
          || (activity.created_by_user_id === actor.actorId && (
            (activity.lead_id && queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId)
            || (activity.opportunity_id && queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId)
            || (activity.client_id && hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.update_own'], idempotency.now))
            || (activity.contact_id && hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id) && hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.update_own'], idempotency.now))
          ));
        if (!canComplete) throw crmError(403, 'ACTIVITY_COMPLETE_FORBIDDEN', 'The actor cannot complete this Activity.');
        database.run('UPDATE activities SET completed_at = ?,completed_by_user_id = ?,updated_at = ?,version = version + 1 WHERE workspace_id = ? AND id = ?', [
          idempotency.now, actor.actorId, idempotency.now, actor.workspaceId, activityId,
        ]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'activity.completed', entityType: 'activity', entityId: activityId,
          before: { completedAt: null }, after: { completedAt: idempotency.now, completedByUserId: actor.actorId },
          reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { activityId, completedAt: idempotency.now, completedByUserId: actor.actorId } } };
      });
    },

    createClient({ actor, payload, idempotency, clientId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may create clients directly.');
        const normalizedName = payload.name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const candidates = queryAll(database, `
          SELECT id,name,website_host FROM clients
          WHERE workspace_id = ? AND normalized_name = ? AND status = 'active'
          ORDER BY created_at DESC LIMIT 10
        `, [actor.workspaceId, normalizedName]);
        if (candidates.length) throw crmError(409, 'DUPLICATE_CLIENT_REVIEW_REQUIRED', 'A client with this normalized name already exists.', { candidates });
        database.run(`
          INSERT INTO clients (id,workspace_id,name,normalized_name,website_host,status,created_by_user_id,created_at,updated_at,version)
          VALUES (?,?,?,?,?,'active',?,?,?,1)
        `, [clientId, actor.workspaceId, payload.name.trim(), normalizedName, payload.websiteHost ?? null, actor.actorId, idempotency.now, idempotency.now]);
        const client = { id: clientId, name: payload.name.trim(), websiteHost: payload.websiteHost ?? null, status: 'active', version: 1 };
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.created', entityType: 'client', entityId: clientId,
          after: client, reason: payload.reason ?? null, at: idempotency.now,
        });
        return { status: 201, body: { data: { client } } };
      });
    },

    updateClient({ actor, clientId, expectedVersion, changes, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const client = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ? AND status = \'active\'', [actor.workspaceId, clientId]);
        if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'Client was not found.');
        const canUpdate = actor.role === 'agency_owner' || Boolean(queryOne(database, `
          SELECT 1 FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
            AND scope_key = 'client.update_profile' AND status = 'active'
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, clientId, actor.actorId, idempotency.now, idempotency.now]));
        if (!canUpdate) throw crmError(403, 'CLIENT_UPDATE_FORBIDDEN', 'The actor does not have client.update_profile scope.');
        if (client.version !== expectedVersion) throw crmError(409, 'CONCURRENT_MODIFICATION', 'The client has changed since it was loaded.');
        const name = changes.name ?? client.name;
        const normalizedName = name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
        const websiteHost = Object.hasOwn(changes, 'websiteHost') ? changes.websiteHost : client.website_host;
        database.run(`
          UPDATE clients SET name = ?,normalized_name = ?,website_host = ?,updated_at = ?,version = version + 1
          WHERE workspace_id = ? AND id = ? AND version = ?
        `, [name, normalizedName, websiteHost, idempotency.now, actor.workspaceId, clientId, expectedVersion]);
        const updated = queryOne(database, 'SELECT * FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, clientId]);
        const mapped = { id: updated.id, name: updated.name, websiteHost: updated.website_host, version: updated.version, updatedAt: updated.updated_at };
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.updated', entityType: 'client', entityId: clientId,
          before: { name: client.name, websiteHost: client.website_host, version: client.version },
          after: mapped, at: idempotency.now,
        });
        return { status: 200, body: { data: { client: mapped } } };
      });
    },

    listContacts({ actor, search }) {
      const clauses = ['c.workspace_id = ?'];
      const values = [actor.workspaceId];
      if (actor.role !== 'agency_owner') {
        clauses.push(`EXISTS (
          SELECT 1 FROM client_contacts cc
          JOIN client_access_grants g ON g.workspace_id = cc.workspace_id AND g.client_id = cc.client_id
          WHERE cc.workspace_id = c.workspace_id AND cc.contact_id = c.id AND cc.valid_to IS NULL
            AND g.subject_user_id = ? AND g.status = 'active'
            AND g.scope_key IN ('client.read','contact.read','contact.link')
            AND (g.starts_at IS NULL OR g.starts_at <= ?)
            AND (g.expires_at IS NULL OR g.expires_at > ?)
        )`);
        const now = new Date().toISOString();
        values.push(actor.actorId, now, now);
      }
      if (search) {
        clauses.push('(c.first_name LIKE ? OR c.last_name LIKE ? OR c.email LIKE ? OR c.phone LIKE ?)');
        const pattern = `%${search}%`;
        values.push(pattern, pattern, pattern, pattern);
      }
      return queryAll(getDatabase(), `
        SELECT c.id,c.first_name,c.last_name,c.email,c.phone,c.job_title,c.created_at,c.updated_at,c.version
        FROM contacts c WHERE ${clauses.join(' AND ')}
        ORDER BY c.last_name COLLATE NOCASE,c.first_name COLLATE NOCASE,c.id LIMIT 100
      `, values).map((row) => ({
        id: row.id, firstName: row.first_name, lastName: row.last_name, email: row.email,
        phone: row.phone, jobTitle: row.job_title, createdAt: row.created_at,
        updatedAt: row.updated_at, version: row.version,
      }));
    },

    createContact({ actor, payload, idempotency, contactId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may create unlinked contacts.');
        const normalizedEmail = payload.email ? payload.email.normalize('NFKC').trim().toLowerCase() : null;
        const normalizedPhone = payload.phone ? payload.phone.replace(/[^+0-9]/g, '') : null;
        if (normalizedEmail) {
          const existing = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND normalized_email = ?', [actor.workspaceId, normalizedEmail]);
          if (existing) throw crmError(409, 'DUPLICATE_CONTACT', 'A contact with this email already exists.', { contactId: existing.id });
        }
        database.run(`
          INSERT INTO contacts (
            id,workspace_id,first_name,last_name,email,normalized_email,phone,normalized_phone,
            job_title,created_by_user_id,created_at,updated_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)
        `, [
          contactId, actor.workspaceId, payload.firstName.trim(), payload.lastName?.trim() || '',
          payload.email?.trim() || null, normalizedEmail, payload.phone?.trim() || null,
          normalizedPhone, payload.jobTitle?.trim() || null, actor.actorId, idempotency.now, idempotency.now,
        ]);
        const contact = { id: contactId, firstName: payload.firstName.trim(), lastName: payload.lastName?.trim() || '', email: payload.email?.trim() || null, phone: payload.phone?.trim() || null, jobTitle: payload.jobTitle?.trim() || null, version: 1 };
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'contact.created', entityType: 'contact', entityId: contactId,
          after: contact, at: idempotency.now,
        });
        return { status: 201, body: { data: { contact } } };
      });
    },

    linkClientContact({ actor, clientId, contactId, relationshipTitle, isPrimary, isBillingContact, validFrom, idempotency, relationshipId, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ? AND status = \'active\'', [actor.workspaceId, clientId]);
        const contact = queryOne(database, 'SELECT id FROM contacts WHERE workspace_id = ? AND id = ?', [actor.workspaceId, contactId]);
        if (!client || !contact) throw crmError(404, 'CLIENT_OR_CONTACT_NOT_FOUND', 'Client or contact was not found.');
        const canLink = actor.role === 'agency_owner' || Boolean(queryOne(database, `
          SELECT 1 FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
            AND scope_key = 'contact.link' AND status = 'active'
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, clientId, actor.actorId, idempotency.now, idempotency.now]));
        if (!canLink) throw crmError(403, 'CONTACT_LINK_FORBIDDEN', 'The actor does not have contact.link scope for this client.');
        const existing = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, clientId, contactId]);
        if (existing) throw crmError(409, 'CONTACT_ALREADY_LINKED', 'This contact is already linked to the client.');
        if (isPrimary) {
          const primary = queryOne(database, 'SELECT id FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND valid_to IS NULL AND is_primary = 1', [actor.workspaceId, clientId]);
          if (primary) throw crmError(409, 'PRIMARY_CONTACT_EXISTS', 'The client already has an active primary contact.');
        }
        database.run(`
          INSERT INTO client_contacts (
            id,workspace_id,client_id,contact_id,relationship_title,is_primary,is_billing_contact,
            valid_from,created_at,version
          ) VALUES (?,?,?,?,?,?,?,?,?,1)
        `, [relationshipId, actor.workspaceId, clientId, contactId, relationshipTitle ?? null, isPrimary ? 1 : 0, isBillingContact ? 1 : 0, validFrom ?? idempotency.now, idempotency.now]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.contact_linked', entityType: 'client', entityId: clientId,
          after: { relationshipId, contactId, isPrimary: Boolean(isPrimary), isBillingContact: Boolean(isBillingContact) }, at: idempotency.now,
        });
        return { status: 201, body: { data: { relationshipId, clientId, contactId, isPrimary: Boolean(isPrimary), isBillingContact: Boolean(isBillingContact) } } };
      });
    },

    unlinkClientContact({ actor, clientId, contactId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        const relationship = queryOne(database, 'SELECT * FROM client_contacts WHERE workspace_id = ? AND client_id = ? AND contact_id = ? AND valid_to IS NULL', [actor.workspaceId, clientId, contactId]);
        if (!relationship) throw crmError(404, 'CLIENT_CONTACT_NOT_FOUND', 'The active client/contact relationship was not found.');
        const canLink = actor.role === 'agency_owner' || Boolean(queryOne(database, `
          SELECT 1 FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ?
            AND scope_key = 'contact.link' AND status = 'active'
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, clientId, actor.actorId, idempotency.now, idempotency.now]));
        if (!canLink) throw crmError(403, 'CONTACT_LINK_FORBIDDEN', 'The actor does not have contact.link scope for this client.');
        database.run(`
          UPDATE client_contacts SET valid_to = ?,ended_at = ?,ended_by_user_id = ?,
            is_primary = 0,is_billing_contact = 0,version = version + 1
          WHERE id = ? AND valid_to IS NULL
        `, [idempotency.now, idempotency.now, actor.actorId, relationship.id]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.contact_unlinked', entityType: 'client', entityId: clientId,
          before: { relationshipId: relationship.id, contactId, isPrimary: Boolean(relationship.is_primary) },
          reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { relationshipId: relationship.id, clientId, contactId, endedAt: idempotency.now } } };
      });
    },

    listClients({ actor }) {
      const clauses = ['c.workspace_id = ?', "c.status = 'active'"];
      const values = [actor.workspaceId];
      if (actor.role !== 'agency_owner') {
        clauses.push(`(
          EXISTS (
            SELECT 1 FROM client_access_grants g
            WHERE g.workspace_id = c.workspace_id AND g.client_id = c.id
              AND g.subject_user_id = ? AND g.status = 'active'
              AND (g.starts_at IS NULL OR g.starts_at <= ?)
              AND (g.expires_at IS NULL OR g.expires_at > ?)
              AND g.scope_key IN ('client.read','client.update_profile')
          )
          OR EXISTS (
            SELECT 1 FROM opportunities o
            WHERE o.workspace_id = c.workspace_id AND o.client_id = c.id AND o.owner_user_id = ?
          )
        )`);
        const now = new Date().toISOString();
        values.push(actor.actorId, now, now, actor.actorId);
      }
      return queryAll(getDatabase(), `
        SELECT c.id,c.name,c.website_host,c.status,c.created_at,c.updated_at,c.version,
          (SELECT COUNT(*) FROM client_contacts cc WHERE cc.workspace_id = c.workspace_id AND cc.client_id = c.id AND cc.valid_to IS NULL) AS active_contact_count
        FROM clients c WHERE ${clauses.join(' AND ')}
        ORDER BY c.name COLLATE NOCASE,c.id
      `, values).map((row) => ({
        id: row.id, name: row.name, websiteHost: row.website_host, status: row.status,
        createdAt: row.created_at, updatedAt: row.updated_at, version: row.version,
        activeContactCount: row.active_contact_count,
      }));
    },

    getClient({ actor, clientId }) {
      const now = new Date().toISOString();
      const client = queryOne(getDatabase(), `
        SELECT c.* FROM clients c
        WHERE c.workspace_id = ? AND c.id = ? AND c.status = 'active'
          AND (
            ? = 'agency_owner'
            OR EXISTS (
              SELECT 1 FROM client_access_grants g
              WHERE g.workspace_id = c.workspace_id AND g.client_id = c.id
                AND g.subject_user_id = ? AND g.status = 'active'
                AND (g.starts_at IS NULL OR g.starts_at <= ?)
                AND (g.expires_at IS NULL OR g.expires_at > ?)
                AND g.scope_key IN ('client.read','client.update_profile')
            )
            OR EXISTS (
              SELECT 1 FROM opportunities o
              WHERE o.workspace_id = c.workspace_id AND o.client_id = c.id AND o.owner_user_id = ?
            )
          )
      `, [actor.workspaceId, clientId, actor.role, actor.actorId, now, now, actor.actorId]);
      if (!client) return null;
      const contacts = queryAll(getDatabase(), `
        SELECT cc.id AS relationship_id,cc.is_primary,cc.is_billing_contact,cc.valid_from,
          c.id,c.first_name,c.last_name,c.email,c.phone,c.job_title
        FROM client_contacts cc JOIN contacts c
          ON c.workspace_id = cc.workspace_id AND c.id = cc.contact_id
        WHERE cc.workspace_id = ? AND cc.client_id = ? AND cc.valid_to IS NULL
        ORDER BY cc.is_primary DESC,c.last_name,c.first_name
      `, [actor.workspaceId, clientId]).map((row) => ({
        relationshipId: row.relationship_id, id: row.id, firstName: row.first_name,
        lastName: row.last_name, email: row.email, phone: row.phone, jobTitle: row.job_title,
        isPrimary: Boolean(row.is_primary), isBillingContact: Boolean(row.is_billing_contact),
        validFrom: row.valid_from,
      }));
      return {
        id: client.id, name: client.name, websiteHost: client.website_host,
        status: client.status, createdAt: client.created_at, updatedAt: client.updated_at,
        version: client.version, contacts,
      };
    },

    listClientAccessGrants({ actor, clientId }) {
      if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may list client access grants.');
      const client = queryOne(getDatabase(), 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, clientId]);
      if (!client) throw crmError(404, 'CLIENT_NOT_FOUND', 'Client was not found.');
      return queryAll(getDatabase(), `
        SELECT id,client_id,subject_user_id,scope_key,status,created_at,starts_at,expires_at,
          revoked_at,revoked_by_user_id,revocation_reason
        FROM client_access_grants WHERE workspace_id = ? AND client_id = ?
        ORDER BY created_at DESC,id
      `, [actor.workspaceId, clientId]).map((row) => ({
        id: row.id, clientId: row.client_id, userId: row.subject_user_id, scope: row.scope_key,
        status: row.status, createdAt: row.created_at, startsAt: row.starts_at,
        expiresAt: row.expires_at, revokedAt: row.revoked_at,
        revokedByUserId: row.revoked_by_user_id, revocationReason: row.revocation_reason,
      }));
    },

    createClientAccessGrants({ actor, clientId, userId, scopes, startsAt, expiresAt, reason, idempotency, grantIds, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may grant client access.');
        if (userId === actor.actorId) throw crmError(403, 'SELF_GRANT_FORBIDDEN', 'Self-grants are not allowed.');
        const client = queryOne(database, 'SELECT id FROM clients WHERE workspace_id = ? AND id = ?', [actor.workspaceId, clientId]);
        const member = queryOne(database, "SELECT user_id FROM workspace_memberships WHERE workspace_id = ? AND user_id = ? AND status = 'active'", [actor.workspaceId, userId]);
        if (!client || !member) throw crmError(404, 'CLIENT_OR_MEMBER_NOT_FOUND', 'Client or active workspace member was not found.');
        const allowed = new Set(['client.read','client.update_profile','contact.read','contact.link','activity.read','activity.create','activity.update_own','opportunity.read']);
        if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > 9
          || new Set(scopes).size !== scopes.length || scopes.some((scope) => !allowed.has(scope))) {
          throw crmError(400, 'INVALID_GRANT_SCOPES', 'The grant scopes are invalid or duplicated.');
        }
        database.run("UPDATE client_access_grants SET status = 'expired' WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?", [actor.workspaceId, clientId, userId, idempotency.now]);
        const existing = queryAll(database, `
          SELECT scope_key FROM client_access_grants
          WHERE workspace_id = ? AND client_id = ? AND subject_user_id = ? AND status = 'active'
        `, [actor.workspaceId, clientId, userId]).map((row) => row.scope_key);
        if (scopes.some((scope) => existing.includes(scope))) {
          throw crmError(409, 'ACTIVE_GRANT_EXISTS', 'At least one requested scope is already active; no grants were created.');
        }
        const grants = [];
        for (let index = 0; index < scopes.length; index += 1) {
          const id = grantIds[index];
          database.run(`
            INSERT INTO client_access_grants (
              id,workspace_id,client_id,subject_user_id,granted_by_user_id,scope_key,status,
              created_at,starts_at,expires_at
            ) VALUES (?,?,?,?,?,?,'active',?,?,?)
          `, [id, actor.workspaceId, clientId, userId, actor.actorId, scopes[index], idempotency.now, startsAt, expiresAt]);
          grants.push({ id, clientId, userId, scope: scopes[index], status: 'active', startsAt, expiresAt });
        }
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.access_grants_created', entityType: 'client', entityId: clientId,
          after: { userId, grantIds: grants.map((grant) => grant.id), scopes }, reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { grants, auditEventId: auditId } } };
      });
    },

    revokeClientAccessGrant({ actor, clientId, grantId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may revoke client access.');
        const grant = queryOne(database, 'SELECT * FROM client_access_grants WHERE workspace_id = ? AND client_id = ? AND id = ?', [actor.workspaceId, clientId, grantId]);
        if (!grant) throw crmError(404, 'GRANT_NOT_FOUND', 'Client access grant was not found.');
        if (grant.status !== 'active' || (grant.expires_at && Date.parse(grant.expires_at) <= Date.parse(idempotency.now))) {
          if (grant.status === 'active') database.run("UPDATE client_access_grants SET status = 'expired' WHERE id = ?", [grantId]);
          return { status: 200, body: { data: { grant: {
            id: grant.id, clientId, userId: grant.subject_user_id, scope: grant.scope_key,
            status: grant.status === 'active' ? 'expired' : grant.status,
            revokedAt: grant.revoked_at, revokedByUserId: grant.revoked_by_user_id,
          } } } };
        }
        database.run(`
          UPDATE client_access_grants SET status = 'revoked',revoked_at = ?,revoked_by_user_id = ?,revocation_reason = ?
          WHERE workspace_id = ? AND client_id = ? AND id = ? AND status = 'active'
        `, [idempotency.now, actor.actorId, reason, actor.workspaceId, clientId, grantId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'client.access_grant_revoked', entityType: 'client', entityId: clientId,
          before: { grantId, scope: grant.scope_key, userId: grant.subject_user_id, status: 'active' },
          after: { grantId, status: 'revoked' }, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { grant: {
          id: grantId, clientId, userId: grant.subject_user_id, scope: grant.scope_key,
          status: 'revoked', revokedAt: idempotency.now, revokedByUserId: actor.actorId,
        } } } };
      });
    },

    createWorkspacePermissionGrants({ actor, userId, permissions, expiresAt, reason, idempotency, grantIds, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may grant workspace permissions.');
        if (userId === actor.actorId) throw crmError(403, 'SELF_GRANT_FORBIDDEN', 'Self-grants are not allowed.');
        const member = queryOne(database, `
          SELECT user_id FROM workspace_memberships
          WHERE workspace_id = ? AND user_id = ? AND status = 'active'
            AND role IN ('sales','agency_operator')
        `, [actor.workspaceId, userId]);
        if (!member) throw crmError(404, 'MEMBER_NOT_FOUND', 'An active Sales or Operator member was not found.');
        const allowed = new Set(['lead.convert','lead.read.all']);
        if (!Array.isArray(permissions) || permissions.length < 1 || permissions.length > 2
          || new Set(permissions).size !== permissions.length || permissions.some((permission) => !allowed.has(permission))) {
          throw crmError(400, 'INVALID_WORKSPACE_PERMISSIONS', 'The workspace permission list is invalid or duplicated.');
        }
        database.run("UPDATE workspace_permission_grants SET status = 'expired' WHERE workspace_id = ? AND subject_user_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?", [actor.workspaceId, userId, idempotency.now]);
        const existing = queryAll(database, `
          SELECT permission_key FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND status = 'active'
        `, [actor.workspaceId, userId]).map((row) => row.permission_key);
        if (permissions.some((permission) => existing.includes(permission))) {
          throw crmError(409, 'ACTIVE_PERMISSION_EXISTS', 'At least one requested permission is already active; no grants were created.');
        }
        const grants = [];
        for (let index = 0; index < permissions.length; index += 1) {
          const id = grantIds[index];
          database.run(`
            INSERT INTO workspace_permission_grants (
              id,workspace_id,subject_user_id,permission_key,granted_by_user_id,status,created_at,expires_at,reason
            ) VALUES (?,?,?,?,?,'active',?,?,?)
          `, [id, actor.workspaceId, userId, permissions[index], actor.actorId, idempotency.now, expiresAt, reason]);
          grants.push({ id, userId, permission: permissions[index], status: 'active', expiresAt });
        }
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'workspace.permission_grants_created', entityType: 'user', entityId: userId,
          after: { grantIds: grants.map((grant) => grant.id), permissions }, reason, at: idempotency.now,
        });
        return { status: 201, body: { data: { grants, auditEventId: auditId } } };
      });
    },

    revokeWorkspacePermissionGrant({ actor, userId, grantId, reason, idempotency, auditId }) {
      return idempotentMutation(getDatabase, persist, idempotency, (database) => {
        if (actor.role !== 'agency_owner') throw crmError(403, 'FORBIDDEN', 'Only the Agency Owner may revoke workspace permissions.');
        const grant = queryOne(database, 'SELECT * FROM workspace_permission_grants WHERE workspace_id = ? AND subject_user_id = ? AND id = ?', [actor.workspaceId, userId, grantId]);
        if (!grant) throw crmError(404, 'GRANT_NOT_FOUND', 'Workspace permission grant was not found.');
        if (grant.status !== 'active' || (grant.expires_at && Date.parse(grant.expires_at) <= Date.parse(idempotency.now))) {
          if (grant.status === 'active') database.run("UPDATE workspace_permission_grants SET status = 'expired' WHERE id = ?", [grantId]);
          return { status: 200, body: { data: { grant: {
            id: grant.id, userId, permission: grant.permission_key,
            status: grant.status === 'active' ? 'expired' : grant.status, revokedAt: grant.revoked_at,
          } } } };
        }
        database.run(`
          UPDATE workspace_permission_grants SET status = 'revoked',revoked_at = ?,revoked_by_user_id = ?
          WHERE workspace_id = ? AND subject_user_id = ? AND id = ? AND status = 'active'
        `, [idempotency.now, actor.actorId, actor.workspaceId, userId, grantId]);
        insertAudit(database, {
          id: auditId, workspaceId: actor.workspaceId, actorId: actor.actorId,
          action: 'workspace.permission_grant_revoked', entityType: 'user', entityId: userId,
          before: { grantId, permission: grant.permission_key, status: 'active' },
          after: { grantId, status: 'revoked' }, reason, at: idempotency.now,
        });
        return { status: 200, body: { data: { grant: {
          id: grantId, userId, permission: grant.permission_key, status: 'revoked', revokedAt: idempotency.now,
        } } } };
      });
    },

    authorizeIdempotencyReplay({ actor, route, response, now }) {
      const database = getDatabase();
      const leadIdFromRoute = route.startsWith('/leads/') ? route.split('/')[2] : null;
      if (route === '/leads' || leadIdFromRoute) {
        const leadId = response?.data?.lead?.id || leadIdFromRoute;
        if (!leadId) return false;
        const lead = queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, leadId]);
        if (!lead) return false;
        const owner = actor.role === 'agency_owner';
        const assigned = lead.owner_user_id === actor.actorId;
        const readAll = owner || Boolean(queryOne(database, `
          SELECT 1 FROM workspace_permission_grants
          WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.read.all'
            AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
        `, [actor.workspaceId, actor.actorId, now]));
        if (route.endsWith('/assignment')) return owner;
        if (route.endsWith('/convert')) {
          const canConvert = owner || (['sales','agency_operator'].includes(actor.role)
            && Boolean(queryOne(database, `
              SELECT 1 FROM workspace_permission_grants
              WHERE workspace_id = ? AND subject_user_id = ? AND permission_key = 'lead.convert'
                AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
            `, [actor.workspaceId, actor.actorId, now])));
          return (owner || assigned || readAll) && canConvert;
        }
        if (route === '/leads') return owner || assigned || readAll;
        return owner || assigned;
      }
      if (route === '/clients' || route === '/contacts' || route.startsWith('/workspace/members/')
        || (route.startsWith('/clients/') && route.includes('/access-grants'))) return actor.role === 'agency_owner';
      const clientIdFromRoute = route.startsWith('/clients/') ? route.split('/')[2] : null;
      if (clientIdFromRoute) {
        if (actor.role === 'agency_owner') return true;
        const clientId = clientIdFromRoute;
        if (route.includes('/contacts')) return hasClientGrant(database, actor.workspaceId, clientId, actor.actorId, ['contact.link'], now);
        return hasClientGrant(database, actor.workspaceId, clientId, actor.actorId, ['client.update_profile'], now);
      }
      if (route === '/opportunities') {
        const opportunityId = response?.data?.opportunity?.id;
        const opportunity = opportunityId ? queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]) : null;
        if (!opportunity || opportunity.owner_user_id !== actor.actorId && actor.role !== 'agency_owner') return false;
        if (actor.role === 'agency_owner') return true;
        const lead = opportunity.lead_id ? queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunity.lead_id]) : null;
        return Boolean(lead && lead.owner_user_id === actor.actorId);
      }
      if (route.startsWith('/opportunities/')) {
        const opportunityId = response?.data?.opportunityId || route.split('/')[2];
        const opportunity = queryOne(database, 'SELECT * FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, opportunityId]);
        if (!opportunity) return false;
        const owner = actor.role === 'agency_owner';
        if (!owner && opportunity.owner_user_id !== actor.actorId) return false;
        if (route.endsWith('/transitions')) {
          if (response?.data?.toStage === 'won' && !owner) return false;
          if (['won','lost'].includes(response?.data?.fromStage) && !owner) return false;
        }
        return true;
      }
      if (route.startsWith('/activities')) {
        const activityId = response?.data?.activity?.id || response?.data?.activityId || (route.startsWith('/activities/') ? route.split('/')[2] : null);
        if (!activityId) return false;
        const activity = queryOne(database, 'SELECT * FROM activities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activityId]);
        if (!activity || (activity.contact_id && !hasCurrentClientContact(database, actor.workspaceId, activity.context_client_id, activity.contact_id))) return false;
        const owner = actor.role === 'agency_owner';
        if (route === '/activities') {
          if (activity.created_by_user_id !== actor.actorId) return false;
          if (owner) return true;
          if (activity.lead_id) return queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId;
          if (activity.opportunity_id) return queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId;
          if (activity.client_id) return hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.create'], now);
          if (activity.contact_id) return hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.create'], now);
          return false;
        }
        if (owner) return true;
        if (activity.created_by_user_id !== actor.actorId) return false;
        if (activity.lead_id) return queryOne(database, 'SELECT owner_user_id FROM leads WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.lead_id])?.owner_user_id === actor.actorId;
        if (activity.opportunity_id) return queryOne(database, 'SELECT owner_user_id FROM opportunities WHERE workspace_id = ? AND id = ?', [actor.workspaceId, activity.opportunity_id])?.owner_user_id === actor.actorId;
        if (activity.client_id) return hasClientGrant(database, actor.workspaceId, activity.client_id, actor.actorId, ['activity.update_own'], now);
        if (activity.contact_id) return hasClientGrant(database, actor.workspaceId, activity.context_client_id, actor.actorId, ['activity.update_own'], now);
        return false;
      }
      return false;
    },

    getOwnerRecoveryState() {
      return queryOne(getDatabase(), `
        SELECT obs.*, u.status AS owner_status
        FROM owner_bootstrap_state obs
        LEFT JOIN users u ON u.id = obs.completed_by_user_id
        WHERE obs.id = 1
      `);
    },

    prepareOwnerRecovery({ operationId, secretHash, newPasswordHash, newRecoverySecretHash, newRecoverySecretExpiresAt, now, auditId, backupHash }) {
      return withTransaction(getDatabase, persist, (database) => {
        const state = queryOne(database, 'SELECT * FROM owner_bootstrap_state WHERE id = 1');
        if (!state || !state.completed_at || !state.completed_by_user_id) {
          throw crmError(409, 'OWNER_BOOTSTRAP_INCOMPLETE', 'Owner bootstrap has not been completed.');
        }
        if (state.pending_recovery_operation_id) {
          if (state.pending_recovery_operation_id !== operationId) {
            throw crmError(409, 'RECOVERY_ALREADY_PENDING', 'A previous owner recovery operation must be resumed first.');
          }
          return { generation: state.pending_recovery_generation, resumed: true, backupHash: state.pending_backup_sha256, workspaceId: state.workspace_id, ownerUserId: state.completed_by_user_id };
        }
        if (state.recovery_secret_hash !== secretHash || state.recovery_secret_used_at
          || state.recovery_secret_generation !== state.security_generation_mirror
          || !state.recovery_secret_expires_at || Date.parse(state.recovery_secret_expires_at) <= Date.parse(now)) {
          throw crmError(403, 'RECOVERY_SECRET_INVALID', 'The recovery secret is invalid, expired, or already used.');
        }
        const generation = state.security_generation_mirror + 1;
        database.run(`
          UPDATE owner_bootstrap_state
          SET pending_recovery_operation_id = ?, pending_recovery_generation = ?,
              pending_password_hash = ?, pending_recovery_secret_hash = ?,
              pending_recovery_secret_expires_at = ?,pending_backup_sha256 = ?
          WHERE id = 1 AND pending_recovery_operation_id IS NULL
        `, [operationId, generation, newPasswordHash, newRecoverySecretHash, newRecoverySecretExpiresAt, backupHash]);
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,after_json,reason,occurred_at)
          VALUES (?,?,?,'local_admin','owner.recovery.started','owner_bootstrap',?,?,'Offline owner recovery prepared',?)
        `, [auditId, state.workspace_id, state.completed_by_user_id, String(state.id), JSON.stringify({ operationId, generation, backupHash }), now]);
        return { generation, resumed: false, workspaceId: state.workspace_id, ownerUserId: state.completed_by_user_id };
      });
    },

    completeOwnerRecovery({ operationId, generation, now, auditId, backupHash }) {
      return withTransaction(getDatabase, persist, (database) => {
        const state = queryOne(database, 'SELECT * FROM owner_bootstrap_state WHERE id = 1');
        if (!state || state.pending_recovery_operation_id !== operationId
          || state.pending_recovery_generation !== generation
          || state.pending_backup_sha256 !== backupHash
          || generation !== state.security_generation_mirror + 1) {
          throw crmError(409, 'RECOVERY_OPERATION_MISMATCH', 'The pending recovery operation does not match the security state.');
        }
        const owner = queryOne(database, `
          SELECT user_id FROM workspace_memberships
          WHERE workspace_id = ? AND role = 'agency_owner' AND status = 'active'
          ORDER BY rowid LIMIT 1
        `, [state.workspace_id]);
        if (!owner) throw crmError(409, 'OWNER_MEMBERSHIP_MISSING', 'The active Agency Owner membership is missing.');
        database.run('UPDATE users SET password_hash = ?,updated_at = ? WHERE id = ?', [state.pending_password_hash, now, owner.user_id]);
        database.run('UPDATE auth_sessions SET revoked_at = ?,version = version + 1 WHERE user_id = ? AND revoked_at IS NULL', [now, owner.user_id]);
        database.run(`
          UPDATE owner_bootstrap_state
          SET recovery_secret_hash = ?,recovery_secret_generation = ?,
              recovery_secret_used_at = NULL,recovery_secret_expires_at = ?,
              security_generation_mirror = ?,last_recovery_operation_id = ?,
              pending_recovery_operation_id = NULL,pending_recovery_generation = NULL,
              pending_password_hash = NULL,pending_recovery_secret_hash = NULL,
              pending_recovery_secret_expires_at = NULL,pending_backup_sha256 = NULL
          WHERE id = 1
        `, [state.pending_recovery_secret_hash, generation, state.pending_recovery_secret_expires_at, generation, operationId]);
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,before_json,after_json,reason,correlation_id,occurred_at)
          VALUES (?,?,?,'local_admin','owner.recovery.completed','owner_bootstrap',?,?,?,?,?,?)
        `, [
          auditId, state.workspace_id, owner.user_id, String(state.id),
          JSON.stringify({ securityGeneration: state.security_generation_mirror }),
          JSON.stringify({ securityGeneration: generation, sessionsRevoked: true, backupHash }),
          'Offline owner recovery completed', operationId, now,
        ]);
        return { workspaceId: state.workspace_id, ownerUserId: owner.user_id, generation };
      });
    },

    bootstrapOwner(owner, recovery) {
      return withTransaction(getDatabase, persist, (database) => {
        const state = queryOne(database, 'SELECT completed_at FROM owner_bootstrap_state WHERE id = 1');
        const existingOwner = queryOne(database, "SELECT user_id FROM workspace_memberships WHERE role = 'agency_owner' AND status = 'active' LIMIT 1");
        if (!state || state.completed_at || existingOwner) throw new Error('Owner bootstrap has already been completed.');
        const workspace = queryOne(database, "SELECT id FROM agency_workspaces WHERE status = 'active' ORDER BY rowid LIMIT 1");
        if (!workspace) throw new Error('No active agency workspace exists.');
        database.run(`
          INSERT INTO users (id,email,normalized_email,display_name,password_hash,status,created_at,updated_at)
          VALUES (?,?,?,?,?,'active',?,?)
        `, [owner.userId, owner.email, owner.normalizedEmail, owner.displayName, owner.passwordHash, owner.at, owner.at]);
        database.run(`
          INSERT INTO workspace_memberships (workspace_id,user_id,role,status,created_at,updated_at)
          VALUES (?,?,'agency_owner','active',?,?)
        `, [workspace.id, owner.userId, owner.at, owner.at]);
        database.run(`
          UPDATE owner_bootstrap_state
          SET completed_at = ?, completed_by_user_id = ?,
              recovery_secret_hash = ?, recovery_secret_generation = ?,
              recovery_secret_used_at = NULL, recovery_secret_expires_at = ?,
              security_generation_mirror = ?, last_recovery_operation_id = NULL,
              pending_recovery_operation_id = NULL, pending_recovery_generation = NULL
          WHERE id = 1 AND completed_at IS NULL
        `, [
          owner.at, owner.userId, recovery.secretHash, recovery.generation,
          recovery.expiresAt, recovery.generation,
        ]);
        database.run(`
          INSERT INTO audit_events (id,workspace_id,actor_user_id,actor_type,action,entity_type,entity_id,reason,occurred_at)
          VALUES (?,?,?,'local_admin','owner.bootstrap.completed','user',?,'Offline first-owner bootstrap',?)
        `, [owner.auditId, workspace.id, owner.userId, owner.userId, owner.at]);
        return { workspaceId: workspace.id, userId: owner.userId };
      });
    },
  });
}
