-- CRM Foundation schema. Existing review tables are intentionally preserved.
-- All timestamps are canonical UTC ISO-8601 strings produced by the application.

CREATE TABLE agency_workspaces (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id)
);

INSERT OR IGNORE INTO agency_workspaces (id, name, status, created_at, updated_at)
VALUES ('00000000-0000-4000-8000-000000000001', 'Majlis OS Agency', 'active',
        strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));

CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL CHECK (length(trim(email)) BETWEEN 3 AND 254),
  normalized_email TEXT NOT NULL CHECK (length(normalized_email) BETWEEN 3 AND 254),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 160),
  password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (normalized_email),
  UNIQUE (id)
);

CREATE TABLE workspace_memberships (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('agency_owner','agency_operator','sales','client_approver','client_contributor')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id),
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX ux_workspace_single_active_owner
ON workspace_memberships(workspace_id)
WHERE role = 'agency_owner' AND status = 'active';

CREATE TABLE workspace_permission_grants (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  subject_user_id TEXT NOT NULL,
  permission_key TEXT NOT NULL CHECK (permission_key IN ('lead.convert','lead.read.all')),
  granted_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  revoked_by_user_id TEXT,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK ((status = 'revoked' AND revoked_at IS NOT NULL AND revoked_by_user_id IS NOT NULL)
      OR (status <> 'revoked' AND revoked_at IS NULL AND revoked_by_user_id IS NULL)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, subject_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, granted_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, revoked_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX ux_workspace_permission_grant_active
ON workspace_permission_grants(workspace_id, subject_user_id, permission_key)
WHERE status = 'active';

CREATE INDEX ix_workspace_permission_grants_subject
ON workspace_permission_grants(workspace_id, subject_user_id, status, expires_at);

CREATE TABLE clients (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  normalized_name TEXT NOT NULL CHECK (length(trim(normalized_name)) BETWEEN 1 AND 240),
  website_host TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, created_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX ix_clients_workspace_name ON clients(workspace_id, normalized_name);
CREATE INDEX ix_clients_workspace_website ON clients(workspace_id, website_host) WHERE website_host IS NOT NULL;

CREATE TABLE contacts (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  first_name TEXT NOT NULL CHECK (length(trim(first_name)) BETWEEN 1 AND 100),
  last_name TEXT NOT NULL DEFAULT '' CHECK (length(last_name) <= 100),
  email TEXT,
  normalized_email TEXT,
  phone TEXT,
  normalized_phone TEXT,
  job_title TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (workspace_id, id),
  CHECK (normalized_email IS NULL OR length(trim(normalized_email)) BETWEEN 3 AND 254),
  CHECK (normalized_phone IS NULL OR length(trim(normalized_phone)) BETWEEN 3 AND 40),
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, created_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX ux_contacts_workspace_email
ON contacts(workspace_id, normalized_email)
WHERE normalized_email IS NOT NULL;

CREATE INDEX ix_contacts_workspace_name
ON contacts(workspace_id, last_name, first_name);

CREATE TABLE client_contacts (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  relationship_title TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  is_billing_contact INTEGER NOT NULL DEFAULT 0 CHECK (is_billing_contact IN (0,1)),
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  ended_by_user_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK ((valid_to IS NULL AND ended_at IS NULL AND ended_by_user_id IS NULL)
      OR (valid_to IS NOT NULL AND ended_at IS NOT NULL AND ended_by_user_id IS NOT NULL AND is_primary = 0 AND is_billing_contact = 0)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, client_id) REFERENCES clients(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, contact_id) REFERENCES contacts(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, ended_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX ux_client_contacts_active_pair
ON client_contacts(workspace_id, client_id, contact_id)
WHERE valid_to IS NULL;

CREATE UNIQUE INDEX ux_client_contacts_active_primary
ON client_contacts(workspace_id, client_id)
WHERE valid_to IS NULL AND is_primary = 1;

CREATE INDEX ix_client_contacts_contact_history
ON client_contacts(workspace_id, contact_id, valid_from, valid_to);

CREATE INDEX ix_client_contacts_client_history
ON client_contacts(workspace_id, client_id, valid_from, valid_to);

CREATE TRIGGER trg_client_contacts_no_overlap_insert
BEFORE INSERT ON client_contacts
WHEN EXISTS (
  SELECT 1 FROM client_contacts AS existing
  WHERE existing.workspace_id = NEW.workspace_id
    AND existing.client_id = NEW.client_id
    AND existing.contact_id = NEW.contact_id
    AND (existing.valid_to IS NULL OR NEW.valid_from < existing.valid_to)
    AND (NEW.valid_to IS NULL OR existing.valid_from < NEW.valid_to)
)
BEGIN
  SELECT RAISE(ABORT, 'CONTACT_RELATIONSHIP_CONFLICT');
END;

CREATE TRIGGER trg_client_contacts_no_overlap_update
BEFORE UPDATE ON client_contacts
WHEN EXISTS (
  SELECT 1 FROM client_contacts AS existing
  WHERE existing.id <> OLD.id
    AND existing.workspace_id = NEW.workspace_id
    AND existing.client_id = NEW.client_id
    AND existing.contact_id = NEW.contact_id
    AND (existing.valid_to IS NULL OR NEW.valid_from < existing.valid_to)
    AND (NEW.valid_to IS NULL OR existing.valid_from < NEW.valid_to)
)
BEGIN
  SELECT RAISE(ABORT, 'CONTACT_RELATIONSHIP_CONFLICT');
END;

CREATE TRIGGER trg_client_contacts_primary_overlap_insert
BEFORE INSERT ON client_contacts
WHEN NEW.is_primary = 1 AND EXISTS (
  SELECT 1 FROM client_contacts AS existing
  WHERE existing.workspace_id = NEW.workspace_id
    AND existing.client_id = NEW.client_id
    AND existing.is_primary = 1
    AND (existing.valid_to IS NULL OR NEW.valid_from < existing.valid_to)
    AND (NEW.valid_to IS NULL OR existing.valid_from < NEW.valid_to)
)
BEGIN
  SELECT RAISE(ABORT, 'PRIMARY_CONTACT_OVERLAP');
END;

CREATE TRIGGER trg_client_contacts_primary_overlap_update
BEFORE UPDATE ON client_contacts
WHEN NEW.is_primary = 1 AND EXISTS (
  SELECT 1 FROM client_contacts AS existing
  WHERE existing.id <> OLD.id
    AND existing.workspace_id = NEW.workspace_id
    AND existing.client_id = NEW.client_id
    AND existing.is_primary = 1
    AND (existing.valid_to IS NULL OR NEW.valid_from < existing.valid_to)
    AND (NEW.valid_to IS NULL OR existing.valid_from < NEW.valid_to)
)
BEGIN
  SELECT RAISE(ABORT, 'PRIMARY_CONTACT_OVERLAP');
END;

CREATE TABLE leads (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  company_name TEXT NOT NULL CHECK (length(trim(company_name)) BETWEEN 1 AND 200),
  normalized_company_name TEXT NOT NULL CHECK (length(trim(normalized_company_name)) BETWEEN 1 AND 240),
  source TEXT NOT NULL CHECK (source IN ('website','referral','social','event','outbound','other')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','qualifying','qualified','nurture','disqualified','converted')),
  owner_user_id TEXT NOT NULL,
  need_summary TEXT,
  next_follow_up_at TEXT,
  qualification_outcome TEXT,
  disqualification_reason TEXT,
  converted_client_id TEXT,
  converted_at TEXT,
  converted_by_user_id TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((status = 'converted' AND converted_client_id IS NOT NULL AND converted_at IS NOT NULL AND converted_by_user_id IS NOT NULL)
      OR (status <> 'converted' AND converted_client_id IS NULL AND converted_at IS NULL AND converted_by_user_id IS NULL)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, created_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, converted_client_id) REFERENCES clients(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, converted_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX ix_leads_workspace_status_created ON leads(workspace_id, status, created_at DESC);
CREATE INDEX ix_leads_workspace_owner_status ON leads(workspace_id, owner_user_id, status, created_at DESC);
CREATE INDEX ix_leads_workspace_company ON leads(workspace_id, normalized_company_name);

CREATE TABLE lead_contacts (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  lead_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  relationship_type TEXT NOT NULL CHECK (relationship_type IN ('decision_maker','billing','technical','other')),
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  created_at TEXT NOT NULL,
  ended_at TEXT,
  ended_by_user_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((ended_at IS NULL AND ended_by_user_id IS NULL) OR (ended_at IS NOT NULL AND ended_by_user_id IS NOT NULL AND is_primary = 0)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, contact_id) REFERENCES contacts(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, ended_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX ux_lead_contacts_active_pair
ON lead_contacts(workspace_id, lead_id, contact_id)
WHERE ended_at IS NULL;

CREATE UNIQUE INDEX ux_lead_contacts_primary
ON lead_contacts(workspace_id, lead_id)
WHERE ended_at IS NULL AND is_primary = 1;

CREATE TABLE opportunities (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  lead_id TEXT,
  client_id TEXT,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  stage_key TEXT NOT NULL CHECK (stage_key IN ('qualification','discovery','proposal','negotiation','won','lost')),
  amount_minor INTEGER,
  currency TEXT,
  expected_close_date TEXT,
  owner_user_id TEXT NOT NULL,
  closed_reason TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((lead_id IS NOT NULL) + (client_id IS NOT NULL) = 1),
  CHECK (amount_minor IS NULL OR (typeof(amount_minor) = 'integer' AND amount_minor >= 0)),
  CHECK ((amount_minor IS NULL AND currency IS NULL) OR (amount_minor IS NOT NULL AND currency IS NOT NULL AND length(currency) = 3)),
  CHECK ((stage_key NOT IN ('won','lost')) OR length(trim(COALESCE(closed_reason,''))) BETWEEN 1 AND 1000),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, client_id) REFERENCES clients(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, created_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX ix_opportunities_workspace_stage ON opportunities(workspace_id, stage_key, updated_at DESC);
CREATE INDEX ix_opportunities_workspace_owner ON opportunities(workspace_id, owner_user_id, stage_key);

CREATE TABLE opportunity_stage_history (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  opportunity_id TEXT NOT NULL,
  from_stage TEXT,
  to_stage TEXT NOT NULL CHECK (to_stage IN ('qualification','discovery','proposal','negotiation','won','lost')),
  actor_user_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id, opportunity_id) REFERENCES opportunities(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX ix_opportunity_history_workspace_time
ON opportunity_stage_history(workspace_id, opportunity_id, occurred_at DESC);

CREATE TRIGGER trg_opportunity_stage_history_no_update
BEFORE UPDATE ON opportunity_stage_history
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;

CREATE TRIGGER trg_opportunity_stage_history_no_delete
BEFORE DELETE ON opportunity_stage_history
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;

CREATE TABLE activities (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  lead_id TEXT,
  client_id TEXT,
  contact_id TEXT,
  context_client_id TEXT,
  opportunity_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('note','call','meeting','email_record','follow_up')),
  summary TEXT NOT NULL CHECK (length(trim(summary)) BETWEEN 1 AND 4000),
  due_at TEXT,
  completed_at TEXT,
  completed_by_user_id TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK ((lead_id IS NOT NULL) + (client_id IS NOT NULL) + (contact_id IS NOT NULL) + (opportunity_id IS NOT NULL) = 1),
  CHECK ((contact_id IS NOT NULL) = (context_client_id IS NOT NULL)),
  CHECK ((completed_at IS NULL AND completed_by_user_id IS NULL) OR (completed_at IS NOT NULL AND completed_by_user_id IS NOT NULL)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, lead_id) REFERENCES leads(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, client_id) REFERENCES clients(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, contact_id) REFERENCES contacts(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, context_client_id) REFERENCES clients(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, opportunity_id) REFERENCES opportunities(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, created_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, completed_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE TRIGGER trg_activities_contact_context_insert
BEFORE INSERT ON activities
WHEN NEW.contact_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM client_contacts
  WHERE workspace_id = NEW.workspace_id
    AND client_id = NEW.context_client_id
    AND contact_id = NEW.contact_id
    AND valid_to IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'ACTIVITY_CONTACT_RELATIONSHIP_REQUIRED');
END;

CREATE TRIGGER trg_activities_contact_context_update
BEFORE UPDATE OF workspace_id, contact_id, context_client_id ON activities
WHEN NEW.contact_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM client_contacts
  WHERE workspace_id = NEW.workspace_id
    AND client_id = NEW.context_client_id
    AND contact_id = NEW.contact_id
    AND valid_to IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'ACTIVITY_CONTACT_RELATIONSHIP_REQUIRED');
END;

CREATE INDEX ix_activities_workspace_due ON activities(workspace_id, due_at, created_at DESC);
CREATE INDEX ix_activities_lead ON activities(workspace_id, lead_id, created_at DESC) WHERE lead_id IS NOT NULL;
CREATE INDEX ix_activities_client ON activities(workspace_id, client_id, created_at DESC) WHERE client_id IS NOT NULL;
CREATE INDEX ix_activities_contact ON activities(workspace_id, context_client_id, contact_id, created_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX ix_activities_opportunity ON activities(workspace_id, opportunity_id, created_at DESC) WHERE opportunity_id IS NOT NULL;

CREATE TABLE client_access_grants (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  subject_user_id TEXT NOT NULL,
  granted_by_user_id TEXT NOT NULL,
  scope_key TEXT NOT NULL CHECK (scope_key IN ('client.read','client.update_profile','contact.read','contact.link','activity.read','activity.create','activity.update_own','opportunity.read','opportunity.propose_transition')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),
  created_at TEXT NOT NULL,
  starts_at TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  revoked_by_user_id TEXT,
  revocation_reason TEXT,
  CHECK (expires_at IS NULL OR expires_at > COALESCE(starts_at, created_at)),
  CHECK ((status = 'revoked' AND revoked_at IS NOT NULL AND revoked_by_user_id IS NOT NULL AND length(trim(COALESCE(revocation_reason,''))) BETWEEN 1 AND 1000)
      OR (status <> 'revoked' AND revoked_at IS NULL AND revoked_by_user_id IS NULL AND revocation_reason IS NULL)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, client_id) REFERENCES clients(workspace_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, subject_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, granted_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, revoked_by_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX ux_client_access_grant_active
ON client_access_grants(workspace_id, client_id, subject_user_id, scope_key)
WHERE status = 'active';

CREATE INDEX ix_client_access_grants_subject
ON client_access_grants(workspace_id, subject_user_id, client_id, status, expires_at);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token_hash TEXT NOT NULL CHECK (length(csrf_token_hash) = 64),
  security_generation INTEGER NOT NULL CHECK (security_generation >= 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  rotated_from_session_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (rotated_from_session_id) REFERENCES auth_sessions(id) ON DELETE RESTRICT
);

CREATE INDEX ix_auth_sessions_user_generation
ON auth_sessions(user_id, security_generation, expires_at)
WHERE revoked_at IS NULL;

CREATE TABLE owner_bootstrap_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  workspace_id TEXT NOT NULL UNIQUE,
  completed_at TEXT,
  completed_by_user_id TEXT,
  recovery_secret_hash TEXT,
  recovery_secret_generation INTEGER,
  recovery_secret_used_at TEXT,
  recovery_secret_expires_at TEXT,
  security_generation_mirror INTEGER NOT NULL DEFAULT 0 CHECK (security_generation_mirror >= 0),
  last_recovery_operation_id TEXT,
  pending_recovery_operation_id TEXT,
  pending_recovery_generation INTEGER,
  pending_password_hash TEXT,
  pending_recovery_secret_hash TEXT,
  pending_recovery_secret_expires_at TEXT,
  pending_backup_sha256 TEXT,
  CHECK (
    (pending_recovery_operation_id IS NULL AND pending_recovery_generation IS NULL
      AND pending_password_hash IS NULL AND pending_recovery_secret_hash IS NULL
      AND pending_recovery_secret_expires_at IS NULL AND pending_backup_sha256 IS NULL)
    OR
    (pending_recovery_operation_id IS NOT NULL AND pending_recovery_generation = security_generation_mirror + 1
      AND pending_password_hash IS NOT NULL AND pending_recovery_secret_hash IS NOT NULL
      AND pending_recovery_secret_expires_at IS NOT NULL AND length(pending_backup_sha256) = 64)
  ),
  CHECK ((completed_at IS NULL AND completed_by_user_id IS NULL)
      OR (completed_at IS NOT NULL AND completed_by_user_id IS NOT NULL)),
  CHECK (recovery_secret_generation IS NULL OR recovery_secret_generation >= 0),
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT,
  FOREIGN KEY (completed_by_user_id) REFERENCES users(id) ON DELETE RESTRICT
);

INSERT OR IGNORE INTO owner_bootstrap_state (id, workspace_id, security_generation_mirror)
VALUES (1, '00000000-0000-4000-8000-000000000001', 0);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_user_id TEXT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('human','system','local_admin')),
  action TEXT NOT NULL CHECK (length(trim(action)) BETWEEN 1 AND 160),
  entity_type TEXT NOT NULL CHECK (length(trim(entity_type)) BETWEEN 1 AND 80),
  entity_id TEXT,
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  reason TEXT,
  correlation_id TEXT,
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX ix_audit_events_entity_time ON audit_events(workspace_id, entity_type, entity_id, occurred_at DESC);
CREATE INDEX ix_audit_events_actor_time ON audit_events(workspace_id, actor_user_id, occurred_at DESC);

CREATE TRIGGER trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;

CREATE TRIGGER trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'APPEND_ONLY');
END;

CREATE TABLE idempotency_records (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  http_method TEXT NOT NULL CHECK (http_method IN ('POST','PATCH','DELETE')),
  normalized_route TEXT NOT NULL CHECK (length(trim(normalized_route)) BETWEEN 1 AND 300),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 16 AND 128),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  operation_state TEXT NOT NULL CHECK (operation_state IN ('pending','completed')),
  response_status INTEGER,
  response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json)),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK ((operation_state = 'pending' AND response_status IS NULL AND response_json IS NULL)
      OR (operation_state = 'completed' AND response_status BETWEEN 200 AND 499 AND response_json IS NOT NULL)),
  UNIQUE (workspace_id, actor_user_id, http_method, normalized_route, key),
  FOREIGN KEY (workspace_id, actor_user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX ix_idempotency_records_expiry ON idempotency_records(expires_at);

CREATE TABLE outbox_events (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (length(trim(event_type)) BETWEEN 1 AND 160),
  aggregate_type TEXT NOT NULL CHECK (length(trim(aggregate_type)) BETWEEN 1 AND 80),
  aggregate_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL,
  published_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  FOREIGN KEY (workspace_id) REFERENCES agency_workspaces(id) ON DELETE RESTRICT
);

CREATE INDEX ix_outbox_pending ON outbox_events(created_at)
WHERE published_at IS NULL;
