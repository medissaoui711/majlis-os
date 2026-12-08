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
               obs.security_generation_mirror
        FROM users AS u
        INNER JOIN workspace_memberships AS wm ON wm.user_id = u.id
        INNER JOIN agency_workspaces AS w ON w.id = wm.workspace_id
        INNER JOIN owner_bootstrap_state AS obs ON obs.workspace_id = wm.workspace_id
        WHERE u.normalized_email = ?
        ORDER BY CASE WHEN wm.role = 'agency_owner' THEN 0 ELSE 1 END
        LIMIT 1
      `, [normalizedEmail]);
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
               obs.security_generation_mirror, w.status AS workspace_status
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
              security_generation_mirror = ?, last_recovery_operation_id = NULL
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
