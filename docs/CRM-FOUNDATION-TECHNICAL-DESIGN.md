# CRM Foundation — Technical Design

**Document ID:** MAJLIS-CRM-TD-001  
**Version:** 0.3.0  
**Status:** DRAFT — V0.3.0 remediation submission; pending independent ITRB review  
**Baseline:** `main` at the time of inspection; Agency Operating Model V1.0  
**Scope authorization:** Planning and architectural design only  
**Implementation authorization:** NOT GRANTED
**Remediation task:** MAJLIS-CRM-ITRB-REMEDIATION-002
**Design review baseline:** V0.2.0 at `5f849338be5ea49acfe34e8891cd47b46b4196b6`

## 1. Executive decision

This design defines the CRM foundation for the Majlis OS digital marketing agency. It covers Leads, Clients, Contacts, Opportunities, pipeline transitions, duplicate controls, server-side authorization, auditability, SQLite migration compatibility, recovery, API contracts, and acceptance tests.

The CRM is a human-operated agency capability. It does not introduce agent runtimes, orchestration, Shared Brain, service catalog, project/task management, or external integrations.

The controlling delivery sequence is the explicit ITRB-approved milestone order confirmed for this review:

1. CRM — this design and its later implementation milestone.
2. Services & Offers.
3. Projects & Tasks.
4. Shared Brain.
5. Agent Orchestration.
6. Marketing integrations and controlled execution.

**Roadmap precedence decision (CRM-DEC-09):** the explicit ITRB-approved sequence is authoritative over older, broader phase groupings in `docs/PHASED-PLAN.md` and `docs/AGENCY-OPERATING-MODEL.md`. Those documents describe grouped phases, not permission to reorder milestones. In particular, the Agency Operating Model's Phase 1 grouping of CRM, Services & Offers, and Projects & Tasks does not make them one implementation milestone; the phased plan's omission of a separately named Services & Offers milestone does not remove it from the approved sequence. CRM must complete its own design and implementation gates before Services & Offers; Services & Offers must precede Projects & Tasks; Shared Brain follows Projects & Tasks. No milestone may be skipped, silently combined, or advanced by this CRM design. This decision resolves sequencing for delivery governance; updating the two broader roadmap documents is a separate documentation task and is not part of this PR.

## 2. Evidence baseline and constraints

### 2.1 Inspected repository facts

The following files were read from `main`:

| File | Observed fact |
|---|---|
| `docs/PHASED-PLAN.md` | Places CRM, Projects & Tasks, and Shared Brain in Agency Operations; the listed sequence is CRM, Projects & Tasks, then Shared Brain. |
| `docs/AGENCY-OPERATING-MODEL.md` | Defines lead capture, discovery, proposal, onboarding, and later delivery lifecycle; requires client/workspace isolation, least privilege, auditability, and fail-closed behavior. |
| `server/index.mjs` | Exposes health, team, review intake/list, and review action routes. No authentication or client authorization middleware was observed in the inspected routes. |
| `server/storage/review-store.mjs` | Uses `sql.js`, loads SQLite from a local data directory, applies sorted SQL migrations recorded in `schema_migrations`, enables foreign keys, uses a process lock, and persists database exports through a temporary file, fsync, and rename. |
| `server/storage/migrations/001-initial.sql` | Creates the existing reviews and idempotency tables. |
| `src/App.tsx` | Current main view is review intake and review history; no CRM interface was observed. |
| `src/context/AppContext.tsx`, `src/components/AppShell.tsx` | Current workspace owner/profile display is presentation state, not proof of authenticated identity. |
| `src/components/ReviewerGate.tsx` | Approval decision is submitted to an API route without demonstrated server-side approver authentication or authorization. |
| `package.json` | Runtime dependencies include Express 5 and sql.js 1.17.0; no authentication package is declared in the inspected manifest. |

### 2.2 Important evidence limits

- The repository file-fetch interface did not provide a reliable directory listing for every migration filename. Migration 001 was observed; the complete migration directory inventory remains to be verified before implementation.
- No live Windows synchronization, SQLite backup, restore drill, or production database inspection was performed for this design.
- No current authentication mechanism was found in the inspected application paths. This is an inspection finding, not proof that no other deployment-level access control exists.
- No code, database, or runtime state was changed while preparing this document.

### 2.3 Design constraints

- Preserve the existing review data and review API behavior.
- Keep the existing local SQLite deployment model for the first CRM implementation.
- Do not treat a client, lead, workspace, or contact identifier supplied by a caller as an authorization credential.
- Enforce authorization in server-side services and repositories, not merely in React route visibility.
- Avoid hard deletion of business records in normal CRM workflows.
- Use integer minor currency units plus ISO currency code for monetary values; never use floating-point currency.
- Keep this design compatible with one agency workspace per installation while retaining explicit workspace ownership in the schema.
- Do not claim multi-tenant hosting, external integrations, or agent execution.

## 3. Domain boundaries and terminology

- **Workspace:** the agency installation's logical security boundary.
- **Lead:** a prospective customer organization or individual before conversion to a client.
- **Client:** an organization or individual with an established agency relationship.
- **Contact:** a person record. A contact may be associated with more than one client through an explicit relationship table.
- **Opportunity:** a qualified commercial possibility associated with a lead or an existing client.
- **Pipeline:** a configured ordered set of opportunity stages.
- **Owner:** authenticated agency owner identity with workspace-wide authority.
- **Client access:** a grant to one or more client records; it is not inferred from possession of a client ID.

The CRM is not a general-purpose contact database. Its purpose is to support the agency's lead qualification and sales pipeline up to a client relationship. Service catalog, proposals as commercial documents, projects, and delivery tasks remain later milestones.

## 4. Lifecycle and state transition rules

### 4.1 Lead lifecycle

Allowed lead statuses:

`new → qualifying → qualified → converted`

Alternative paths:

- `new | qualifying → nurture`
- `new | qualifying | qualified → disqualified`
- `nurture → qualifying`
- `qualified → nurture`

Rules:

1. A newly captured lead starts as `new`.
2. Qualification requires a recorded owner, source, and qualification outcome. Missing information may remain explicitly unknown; it must not be fabricated.
3. A lead may become `qualified` only after required contactability and need fields pass validation or an authorized user records an exception reason.
4. `converted` is a terminal lead status. Reversal requires a dedicated audited administrative correction, not an ordinary status update.
5. `disqualified` requires a reason code and optional note.
6. `nurture` requires a next-review date or an explicit no-follow-up reason.
7. Every transition records actor, timestamp, previous status, new status, and reason.

### 4.2 Lead-to-Client conversion

Conversion is one atomic server-side operation:

1. Authenticate the actor and resolve the trusted workspace membership and current authorization version.
2. Require `lead.convert`; an `agency_owner` has it intrinsically, while a `sales` member requires an active owner-issued workspace permission grant. Also require the actor to own/be assigned the lead, or hold `lead.read.all` for that workspace. Client access grants never imply lead visibility or conversion authority.
3. Load and lock the lead within the authorized workspace and verify the same lead-scope rule again inside the write transaction.
3. Confirm lead status is `qualified` and it is not already converted.
4. Run duplicate candidate checks against active clients and contacts.
5. Require explicit resolution for any high-confidence existing-client match; never silently create a second client or silently merge records.
6. Create a client, or link to a pre-existing client only when an authorized actor explicitly chooses the verified match.
7. Link one or more contacts using `client_contacts`; preserve contact identity and relationship metadata.
8. Create at least one opportunity only when the caller requests it and supplies the required opportunity fields. The conversion endpoint may optionally create the initial opportunity in the same transaction.
9. Mark the lead converted and record `converted_client_id`, `converted_at`, and `converted_by_user_id`.
10. Append audit events and stage history in the same transaction.
11. Commit, then publish a post-commit event through a reliable outbox in a later implementation; do not broadcast an event before durable commit.

A repeated request with the same idempotency key returns the original conversion result. A repeated request with a different key must still fail safely because the lead is already converted. The normative key format, scope, request hashing, concurrency, replay, conflict, and retention contract for every write is defined in Section 8.1 and applies here.

### 4.3 Opportunity pipeline

Default stages (configurable only through a future authorized administration workflow):

| Order | Stage key | Meaning | Default probability |
|---:|---|---|---:|
| 10 | `qualification` | Need and fit being assessed | 10 |
| 20 | `discovery` | Business context and requirements being collected | 20 |
| 30 | `proposal` | Proposal preparation or presentation | 40 |
| 40 | `negotiation` | Scope or commercial terms under discussion | 60 |
| 50 | `won` | Explicitly accepted commercial outcome | 100 |
| 60 | `lost` | Opportunity closed without a sale | 0 |

Probability values are planning defaults, not forecasts or promises. They must be configurable and versioned if changed.

Transition rules:

- Forward and backward movement is allowed only through an explicit transition endpoint.
- Moving to `won` requires a recorded win reason and confirmation that the agency owner approved the commercial outcome. This CRM stage is not itself a signed contract.
- Moving to `lost` requires a loss reason.
- Reopening a `won` or `lost` opportunity creates a new audited transition with reason; the previous stage history remains.
- A stage transition must atomically update the current stage and append an immutable stage-history row.
- Monetary value is optional until known. If present, `amount_minor` must be a non-negative integer and `currency` must be a valid ISO 4217 code.
- Expected close date is a date-only value; timestamps are UTC ISO 8601.

## 5. Duplicate prevention and record matching

Duplicate prevention is layered. Database constraints are authoritative for exact duplicates; application matching identifies possible duplicates for human resolution.

### 5.1 Normalization

- Email: trim, Unicode normalize, lowercase the domain and local part for matching; retain the original display value separately. Do not remove dots or plus tags because those transformations are provider-specific.
- Phone: parse to E.164 only when a country context is known; retain raw input and mark normalization confidence.
- Website: normalize scheme/host, lowercase host, remove default ports and common tracking query parameters; do not equate unrelated subdomains automatically.
- Organization name: Unicode normalize, trim, collapse whitespace, case-fold for candidate search; preserve original display name.
- All normalized values are generated server-side, never trusted from client input.

### 5.2 Lead duplicate policy

A lead is an exact duplicate candidate when one of these matches within the same workspace:

1. Same normalized email for a primary contact.
2. Same normalized phone for a primary contact, provided the number is marked valid.
3. Same normalized website host and a sufficiently similar organization name.

Exact duplicate constraints should be implemented with normalized columns and partial unique indexes where the SQLite version supports the intended predicate. If uniqueness cannot be safely expressed, use a transaction plus explicit duplicate lookup and a deterministic key table.

Candidate matches based on organization-name similarity alone are warnings, not automatic blockers. The UI must show why a record matched.

### 5.3 Client/contact duplicate policy

- A contact may belong to multiple clients.
- A contact's normalized email is unique per workspace only when non-null; shared inboxes should be represented as organization contact channels rather than silently forcing two people into one contact.
- A contact may have multiple phone numbers in a future extension; the initial design keeps one primary normalized phone plus raw value.
- A client duplicate candidate uses verified website host, normalized organization name, and optional government/company registration identifier if the agency lawfully collects it.
- No automatic merge. Merge is out of scope for the first CRM release and requires a separately designed, reversible, audited workflow.

### 5.4 Idempotency

Write endpoints accept an `Idempotency-Key` header. Store the key, authenticated actor, workspace, operation name, request-body hash, response status, and response body reference. Reuse with the same operation and same body returns the original result. Reuse with a different body returns HTTP 409. Retention must exceed the maximum client retry window and must not be coupled to the existing review store's 200-row retention policy.

## 6. Proposed ERD

The following ERD is logical, not an existing database schema.

```mermaid
erDiagram
  AGENCY_WORKSPACES ||--o{ USERS : contains
  AGENCY_WORKSPACES ||--o{ WORKSPACE_MEMBERSHIPS : has
  USERS ||--o{ WORKSPACE_MEMBERSHIPS : joins
  CLIENTS ||--o{ CLIENT_ACCESS_GRANTS : protects
  USERS ||--o{ CLIENT_ACCESS_GRANTS : receives
  USERS ||--o{ CLIENT_ACCESS_GRANTS : grants
  USERS ||--o{ CLIENT_ACCESS_GRANTS : revokes
  AGENCY_WORKSPACES ||--o{ WORKSPACE_PERMISSION_GRANTS : scopes
  USERS ||--o{ WORKSPACE_PERMISSION_GRANTS : receives
  USERS ||--o{ WORKSPACE_PERMISSION_GRANTS : grants
  USERS ||--o{ WORKSPACE_PERMISSION_GRANTS : revokes
  AGENCY_WORKSPACES ||--o{ CLIENTS : owns
  AGENCY_WORKSPACES ||--o{ LEADS : owns
  AGENCY_WORKSPACES ||--o{ CONTACTS : owns
  CLIENTS ||--o{ CLIENT_CONTACTS : has
  CONTACTS ||--o{ CLIENT_CONTACTS : linked
  LEADS ||--o{ LEAD_CONTACTS : has
  CONTACTS ||--o{ LEAD_CONTACTS : linked
  LEADS ||--o{ OPPORTUNITIES : may_generate
  CLIENTS ||--o{ OPPORTUNITIES : owns
  OPPORTUNITIES ||--o{ OPPORTUNITY_STAGE_HISTORY : records
  OPPORTUNITIES ||--o{ ACTIVITIES : tracks
  LEADS ||--o{ ACTIVITIES : tracks
  CLIENTS ||--o{ ACTIVITIES : tracks
  CONTACTS ||--o{ ACTIVITIES : tracks
  CLIENTS ||--o{ ACTIVITIES : scopes_contact_activity
  USERS ||--o{ AUDIT_EVENTS : acts
  AGENCY_WORKSPACES ||--o{ AUDIT_EVENTS : scopes
  AGENCY_WORKSPACES ||--o{ IDEMPOTENCY_RECORDS : scopes
  AGENCY_WORKSPACES ||--o{ OWNER_BOOTSTRAP_STATE : controls
  USERS ||--o{ AUTH_SESSIONS : owns
  USERS ||--o{ OWNER_BOOTSTRAP_STATE : bootstraps
```

### 6.1 Table definitions and key constraints

| Table | Essential columns | Constraints / notes |
|---|---|---|
| `agency_workspaces` | `id`, `name`, `status`, timestamps | One active workspace for the current single-installation deployment; schema retains workspace key. |
| `users` | `id`, `email`, `normalized_email`, `display_name`, `status`, timestamps | Unique normalized email; password/session fields only after authentication ADR. |
| `workspace_memberships` | `workspace_id`, `user_id`, `role`, `status` | Unique workspace/user; role is allowlisted. Membership grants workspace membership only; it does not implicitly grant access to every client. |
| `client_access_grants` | `id`, `workspace_id`, `client_id`, `subject_user_id`, `granted_by_user_id`, `scope_key`, `status`, `created_at`, `starts_at`, `expires_at`, `revoked_at`, `revoked_by_user_id`, `revocation_reason` | One row per subject/client/scope grant; composite FKs include workspace; scope allowlist; status `active/revoked/expired`; expiry and revocation enforced on every request; grant/revoke actor references users. Unique active tuple `(workspace_id, client_id, subject_user_id, scope_key)`; CHECK requires revoked metadata only for revoked rows. No self-grant. |
| `workspace_permission_grants` | `id`, `workspace_id`, `subject_user_id`, `permission_key`, `granted_by_user_id`, `status`, `created_at`, `expires_at`, `revoked_at`, `revoked_by_user_id`, `reason` | One row per workspace/user/permission; v1 allowlist includes `lead.convert` and `lead.read.all`; only `agency_owner` may grant/revoke; unique active tuple; membership and expiry checked on every request. This table does not grant client access or owner authority. |
| `auth_sessions` | `id`, `user_id`, `token_hash`, `security_generation`, `created_at`, `expires_at`, `last_seen_at`, `revoked_at`, `rotated_from_session_id`, `version` | Store only a cryptographic hash of an opaque random token; session is valid only when its generation equals the external security anchor; index active sessions by user/generation; revocation checked server-side. |
| `owner_bootstrap_state` | `id`, `workspace_id`, `completed_at`, `completed_by_user_id`, `recovery_secret_hash`, `recovery_secret_generation`, `recovery_secret_used_at`, `recovery_secret_expires_at`, `security_generation_mirror`, `last_recovery_operation_id` | Singleton per installation/workspace; secret hash is single-use and generation-bound; DB generation is only a mirror of the external anchor and cannot override it. |
| `clients` | `id`, `workspace_id`, `name`, `normalized_name`, `website_host`, `status`, `created_by`, timestamps | Unique workspace/id; indexes on normalized name and website host; soft archive. |
| `contacts` | `id`, `workspace_id`, `first_name`, `last_name`, `email`, `normalized_email`, `phone`, `normalized_phone`, timestamps | Unique workspace/normalized_email where non-null; no cross-workspace references. |
| `client_contacts` | `id`, `workspace_id`, `client_id`, `contact_id`, `relationship_title`, `is_primary`, `is_billing_contact`, `valid_from`, `valid_to`, `created_at`, `ended_at`, `ended_by_user_id` | Composite FKs to client and contact; half-open validity interval [valid_from, valid_to); valid_to NULL means current/open-ended; v1 forbids future valid_from; partial unique indexes prevent duplicate current pair and multiple current primary contacts; overlap triggers plus BEGIN IMMEDIATE serialize interval changes. |
| `leads` | `id`, `workspace_id`, `company_name`, `normalized_company_name`, `source`, `status`, `owner_user_id`, `need_summary`, `next_follow_up_at`, conversion fields, timestamps | Status CHECK; workspace-scoped indexes; converted client FK nullable until conversion. |
| `lead_contacts` | `workspace_id`, `lead_id`, `contact_id`, `relationship_type`, `is_primary` | Composite FKs; a contact can be linked to a lead and later a client. |
| `opportunities` | `id`, `workspace_id`, `lead_id`, `client_id`, `name`, `stage_key`, `amount_minor`, `currency`, `expected_close_date`, `owner_user_id`, `closed_reason`, timestamps | Exactly one of lead_id/client_id may be set according to lifecycle; stage and amount validated. |
| `opportunity_stage_history` | `id`, `workspace_id`, `opportunity_id`, `from_stage`, `to_stage`, `actor_user_id`, `reason`, `occurred_at` | Append-only; no UPDATE/DELETE in application repositories. |
| `activities` | `id`, `workspace_id`, `lead_id`, `client_id`, `contact_id`, `context_client_id`, `opportunity_id`, `type`, `summary`, `due_at`, `completed_at`, `completed_by_user_id`, `created_by` | Exactly one primary parent among lead_id/client_id/contact_id/opportunity_id; context_client_id is required only for a Contact parent and identifies the client relationship used for authorization; composite workspace FKs plus a trigger enforce the current client/contact link; parent/context are immutable in v1. |
| `audit_events` | `id`, `workspace_id`, `actor_user_id`, `actor_type`, `action`, `entity_type`, `entity_id`, `before_json`, `after_json`, `reason`, `correlation_id`, `occurred_at` | Append-only; redact credentials and unnecessary personal data; indexed by entity/time and actor/time. |
| `idempotency_records` | `workspace_id`, `actor_user_id`, `http_method`, `normalized_route`, `key`, `request_hash`, `operation_state`, `response_status`, `response_json`, `created_at`, `expires_at` | Unique workspace/actor/method/normalized-route/key; stores canonical request hash and replayable response; transactionally reserved/finalized with the domain mutation. |
| `outbox_events` | `id`, `workspace_id`, `event_type`, `aggregate_type`, `aggregate_id`, `payload_json`, `created_at`, `published_at` | Persisted in same transaction as domain change; delivery/retry is later implementation detail. |

All client-owned tables include `workspace_id`. Repository queries must constrain workspace and authorized client scope. Composite foreign keys should include `workspace_id` to prevent cross-workspace references even if application code is defective.

### 6.2 Contact relationship temporal semantics and SQLite indexes

The following definitions are normative for the first CRM migration. All timestamps are UTC RFC 3339/ISO 8601 strings in one canonical fixed-width representation so lexical comparison is chronological. valid_from is required and defaults to the transaction timestamp; valid_to is nullable. Intervals are half-open: a relationship is valid at instant t exactly when valid_from <= t AND (valid_to IS NULL OR t < valid_to). Adjacent intervals may meet at an endpoint without overlapping.

- Current/active relationship: valid_to IS NULL. V1 does not schedule future relationship starts; insert/update requires valid_from <= transaction timestamp.
- Primary: is_primary = 1 means the current primary contact for that client. A current primary row must be active. A client may have zero or one current primary contact.
- Ended relationship: set valid_to to the transaction timestamp and populate ended_at/ended_by_user_id; do not delete the row. valid_to must be strictly greater than valid_from. Ending also sets is_primary=0 and is_billing_contact=0 in the same transaction.
- NULL valid_to means positive infinity for overlap detection. NULL normalized_email/phone means no uniqueness claim and is excluded from the corresponding partial unique index. Empty normalized strings are invalid.

Required index definitions (column order and predicates are normative). The following CREATE INDEX statements are executable SQL; subsequent CHECK expressions are clauses to embed in their respective CREATE TABLE definitions, not standalone statements:

~~~sql
CREATE UNIQUE INDEX ux_contacts_workspace_email
ON contacts(workspace_id, normalized_email)
WHERE normalized_email IS NOT NULL;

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
~~~

Normalized phone is a duplicate candidate, not a hard unique key in v1, because shared/household numbers are possible.

Partial unique indexes prevent duplicate current relationships and multiple current primaries, but cannot alone prohibit overlapping historical intervals. The migration must add BEFORE INSERT and BEFORE UPDATE triggers (or an equivalently reviewed transaction guard) that reject any row for the same workspace/client/contact whose interval overlaps the proposed interval, excluding the row being updated. The overlap predicate is:

~~~sql
(existing.valid_to IS NULL OR NEW.valid_from < existing.valid_to)
AND
(NEW.valid_to IS NULL OR existing.valid_from < NEW.valid_to)
~~~

The trigger must also reject a second primary interval that overlaps an existing primary interval for the same workspace/client, using the same half-open predicate and is_primary=1. Application writes must execute BEGIN IMMEDIATE, validate client/contact workspace equality, perform the relationship mutation, and commit the audit event atomically. A uniqueness/trigger conflict maps to HTTP 409 CONTACT_RELATIONSHIP_CONFLICT; a stale expected version maps to HTTP 409 CONCURRENT_MODIFICATION. SQLite single-writer serialization plus BEGIN IMMEDIATE prevents two writers from both passing a read-before-write overlap check. The trigger remains the database-level backstop.

For mutable Contact and relationship rows, PATCH requires an If-Match entity version. The server compares it in the same write transaction and increments it on success. No last-write-wins silent overwrite is permitted.


`client_access_grants` is the authoritative persisted source for client-level authorization. `allowedClientIds` is a derived, request-scoped result—not a stored or caller-supplied authority. Every grant row is evaluated for matching workspace, subject user, client, scope, `status='active'`, `starts_at <= now` (or NULL), and `expires_at > now` (or NULL). Revoked/expired rows never authorize. No positive authorization cache may outlive a request; if a later implementation introduces caching, grant mutations must increment a workspace/user authorization version and invalidate all affected sessions/caches before the mutation is considered committed. Cross-workspace grants are rejected by composite foreign keys.

### 6.3 Relationship cardinality

- Workspace 1:N users through memberships; user N:M workspaces in the schema, even though first deployment uses one.
- Workspace 1:N clients, leads, contacts, opportunities, and audit events.
- Client N:M contacts through `client_contacts`.
- Lead N:M contacts through `lead_contacts`.
- Lead 1:N opportunities before conversion; after conversion, opportunities may be re-parented to the resulting client only through an audited conversion transaction.
- Opportunity 1:N immutable stage history.
- Activity belongs to exactly one primary CRM aggregate (lead, client, contact, or opportunity). A Contact parent is valid only while it has at least one active same-workspace client relationship.


## 7. Authentication and server-side authorization

### 7.1 Authentication prerequisite and transport security

The inspected API has no demonstrated authenticated principal. CRM implementation remains blocked until the authentication and transport controls below are implemented and independently tested.

**Transport policy (normative):**

1. HTTPS is mandatory for every non-local connection, including browser-to-edge, proxy-to-origin, API, and administrative web traffic. The application rejects every non-local HTTP request before routing or authentication; it never permits an authenticated request over non-local HTTP.
2. Plain HTTP is permitted only when the TCP peer and requested host are loopback/localhost: IPv4 127.0.0.0/8, IPv6 ::1, or the literal localhost. Private LAN addresses, RFC1918 addresses, link-local addresses, container bridge addresses, and arbitrary hostnames are not local exceptions.
3. In deployed mode, the session cookie is always Secure; HttpOnly; SameSite=Lax; Path=/; with no Domain attribute and a __Host- name (for example, __Host-majlis_session). State-changing cookie-authenticated requests additionally require a CSRF token and an exact allowed Origin.
4. For loopback-only development over HTTP, use a separate cookie name (for example, majlis_session_local) with HttpOnly; SameSite=Strict; Path=/, no Domain, and Secure omitted only because browsers cannot send Secure cookies over loopback HTTP. This local cookie is rejected whenever the request is not loopback. Deployed mode must never fall back to it.
5. SameSite is defense-in-depth, not a replacement for CSRF validation. Cookie values are opaque high-entropy tokens; only token hashes are persisted. Rotate on login, privilege changes, and credential changes; revoke on logout, password reset, grant/permission revocation affecting access, membership suspension, and owner recovery.

**Reverse proxy trust boundary:**

- Direct TLS termination at the application is preferred. If TLS terminates at a reverse proxy, the proxy-to-application hop must use a protected private channel (TLS or host-local Unix/named pipe equivalent) and the application must be unreachable directly from untrusted networks.
- Configure an explicit trusted proxy IP/CIDR allowlist or exact hop count; do not use blanket trust proxy = true. Trust Forwarded / X-Forwarded-Proto / X-Forwarded-For only when the immediate socket peer matches the configured trusted proxy. The edge proxy must strip client-supplied forwarded headers and set canonical values.
- Reject malformed, duplicated, comma-ambiguous, or unexpected forwarded-proto chains. Require exactly https as the effective external scheme. Validate Host against configured public hostnames.
- If a request arrives from an untrusted peer with forwarded headers, ignore those headers and evaluate direct transport. An attacker-supplied X-Forwarded-Proto: https must never turn HTTP into a trusted request.
- Fail closed when proxy trust configuration is absent or inconsistent in a deployment relying on proxy TLS termination.

**First-owner bootstrap and recovery:**

- Explicit first-run owner bootstrap is local/offline CLI only; no public setup endpoint and no public self-registration. Acquire an exclusive process lock, verify workspace and database integrity, verify no active owner and incomplete bootstrap state, then create user + owner membership + bootstrap completion atomically. Concurrent attempts yield exactly one success.
- Password entry is interactive on a TTY; passwords are prohibited in argv, environment variables, command output, logs, and audit payloads. Use a reviewed password hashing algorithm (Argon2id preferred; exact dependency requires a security ADR).
- Generate a cryptographically random one-time recovery secret, display once, persist only a strong hash and metadata, and require offline storage. Never return it over HTTP or write it to logs.
- Recovery is local/offline CLI only and requires host access, exclusive process lock, verified backup, valid unused secret, interactive confirmation, and a trusted monotonic security anchor as defined in Section 11. The secret is bound to the current security generation. Successful recovery increments the external generation first, then rotates credentials, revokes all sessions, consumes the secret, creates a replacement secret, and writes audit state. The two-phase protocol and crash behavior are defined in Section 11.2.
- A lost/expired secret does not authorize automatic owner recreation. Break-glass requires a separate owner-approved runbook, host-level administrative control, verified backup, external anchor reconciliation, and immutable audit evidence.
- Bootstrap/recovery refuses if DB integrity checks fail, the process lock cannot be acquired, the external security anchor is unavailable, or its generation cannot be reconciled. Exact CLI packaging and cryptographic dependencies remain decisions subject to security review.

### 7.2 Trusted principal, roles, and permission identifiers

Every request resolves actorId, workspaceId, active membership, role, permission grants, client grants, and current security generation from server-controlled state. User ID, role, workspace ID, allowedClientIds, or permission list supplied by caller is never trusted.

Roles:

- agency_owner: intrinsic workspace-wide CRM authority and authority to administer memberships, workspace permission grants, and client access grants. Owner status is not grantable through either grant table.
- agency_operator: no implicit all-record access; receives only explicit owner-delegated workspace permissions and assigned scopes.
- sales: may see only leads assigned to that actor unless separately granted lead.read.all; may convert only when explicitly granted lead.convert.
- client_approver: only client/contact/opportunity records within explicit client grants and scopes; no workspace-wide lead visibility.
- client_contributor: limited read and permitted activity operations within explicit client grants; no commercial transition or membership changes.

Permission identifiers are exact, case-sensitive, namespaced strings. V1 allowlists:

- lead.read.assigned — intrinsic to active Sales and Operator memberships; restricts visibility to leads assigned to the actor.
- lead.read.all — owner-only workspace permission grant to an eligible Sales/Operator member; allows workspace lead visibility, but does not itself authorize conversion.
- lead.convert — explicit owner-issued workspace permission grant; permits eligible Sales/Operator member to convert only a lead visible to that actor under lead.read.assigned or lead.read.all.
- client.read, client.update_profile, contact.read, contact.link, activity.read, activity.create, activity.update_own, opportunity.read, opportunity.propose_transition — client-scoped grant scopes only.

**Conversion authorization rule:** the permission identifier is exactly lead.convert. agency_owner possesses it intrinsically. A Sales or Operator member is eligible only if the owner created an active, unexpired workspace_permission_grants row for lead.convert. The actor must also have active workspace membership and visibility of the specific lead: assigned owner match or separate lead.read.all permission. The server checks all conditions inside the conversion transaction immediately before mutation. A client access grant, client role, UI affordance, Idempotency-Key, lead ID, or request-body actor field cannot satisfy this check. Client and workspace permission grants are separate tables and separate authorization domains.

**Granting authority:** only an authenticated agency_owner may grant or revoke lead.convert and lead.read.all for active workspace members. No user may grant to self. A permission grant never grants agency_owner, membership, role administration, or client scopes.

### 7.3 Client access grant lifecycle

client_access_grants remains one row per subject/client/scope. The POST endpoint accepts an array of scopes but creates one database row per scope in one transaction; its response returns an array of grant objects, never a singular ambiguous Grant ID. All scopes are validated before any insert. If any scope is invalid, duplicated, already active, or fails an FK/constraint, the entire operation rolls back. One operation-level audit event records all created grant IDs and scope keys.

- Only agency_owner may create or revoke grants in v1; expiry is immutable after creation in v1.
- Subject must be an active member of the same workspace; client must belong to that workspace; self-grants are rejected.
- Active means status='active', starts_at IS NULL OR starts_at <= now, and expires_at IS NULL OR now < expires_at.
- Every authorization decision checks current persisted state and active membership. Revocation, expiry, or membership suspension denies on the next request; no positive authorization cache may outlive the request.
- Revoke is a soft state transition; never delete the grant row. Repeated revoke returns existing revoked state without duplicate audit events.
- client_access_grants cannot authorize lead visibility or lead conversion.

### 7.4 Lead visibility and fail-closed enforcement

- agency_owner may list/read all leads in its workspace.
- sales may list/read only leads where leads.owner_user_id = actorId, unless actor has active lead.read.all.
- agency_operator may see only assigned leads unless owner grants lead.read.all; there is no implicit workspace-wide operator privilege.
- Client roles and client access grants never expose Leads. No client role may call lead list, detail, assignment, transition, duplicate-check, or conversion routes.
- Lead create assigns owner_user_id = actorId server-side. Reassignment is owner-only in v1. A lead selector in URL/body is never proof of visibility.
- All list, search, detail, duplicate-check, update, transition, and conversion queries include workspace and lead visibility predicates. Out-of-scope IDs return 404 to prevent enumeration.

### 7.5 Authorization matrix

Legend: A = all workspace records; S = assigned lead/opportunity scope; G = explicit client grant; P = active workspace permission grant; — = denied.

| Resource/action | Owner | Operator | Sales | Client approver | Client contributor |
|---|---:|---:|---:|---:|---:|
| List/read leads | A | S or P(lead.read.all) | S or P(lead.read.all) | — | — |
| Create lead | A | Assigned to self | Assigned to self | — | — |
| Update assigned lead | A | S | S | — | — |
| Reassign lead | A | — | — | — | — |
| Convert visible qualified lead | A (intrinsic lead.convert) | S + P(lead.convert) | S + P(lead.convert) | — | — |
| List/read clients | A | G or explicit delegated client scope | G or assigned opportunity scope | G | G |
| Update client profile | A | G + delegated scope | limited assigned scope | G + client.update_profile | — |
| Read/link contacts | A | G + delegated scope | assigned scope | G + contact.read / contact.link | G + contact.read |
| Create/update opportunities | A | assigned/delegated scope | assigned scope | — | — |
| Propose opportunity transition | A | delegated scope | assigned scope | — | — |
| Finalize won/reopen terminal stage | Owner only | — | — | — | — |
| Create/read activities | A | only authorized parent scope | only authorized parent scope | G + activity.* | G + activity.* within allowlist |
| Read audit events | A | explicitly delegated subset | own actions only | client-visible subset only | — |
| Manage memberships/roles | A | — | — | — | — |
| Grant/revoke workspace permissions | A | — | — | — | — |
| Grant/revoke client access | A | — | — | — | — |
| First-owner bootstrap/recovery | Local host operator, offline CLI only | — | — | — | — |

### 7.6 Server-side enforcement requirements

- Authentication middleware runs before every CRM route; non-local HTTP is rejected before session authentication.
- One authorization service builds typed request context from verified session, active membership, role, permission grants, client grants, and security generation.
- Repositories require that context; no unscoped getById(id) is exposed for protected entities.
- Every SELECT/UPDATE/DELETE includes workspace plus record visibility/client-scope predicates.
- Conversion repeats actor, role, lead.convert, lead visibility, status, and duplicate checks inside the same transaction as the write.
- Grant/permission revocation and membership suspension are effective on the next request; no session claim or UI state can preserve access.
- Denials are audited with minimal metadata and without disclosing record contents. Missing identity, membership, permission, grant, scope, secure transport, or anchor state is deny-by-default.

## 8. API contracts

Base path: `/api/v1/crm`. JSON request/response. UTC ISO 8601 timestamps. All state-changing requests (POST, PATCH, DELETE, including transitions, grant operations, activity operations, and conversion) require authentication, CSRF protection where cookie sessions are used, and an `Idempotency-Key` header. The key is 16–128 printable ASCII characters; it is scoped by workspace, authenticated actor, HTTP method, and normalized route. The server stores a canonical request-body SHA-256, operation state, response status/body, and timestamps. Same key + same request hash replays the original response; same key + different hash returns 409 `IDEMPOTENCY_KEY_REUSED`; concurrent same-key requests serialize so only one mutation commits. Retain records for at least 7 days (or longer than the supported retry horizon if configured). Expired keys may be pruned only after their retention window. The key is never an authorization credential.

### 8.1 Common response and error contract

Success envelope:

```json
{
  "data": {},
  "meta": {
    "requestId": "uuid",
    "cursor": null
  }
}
```

Error envelope:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "The request is invalid.",
    "fields": { "email": "Invalid email address." },
    "requestId": "uuid"
  }
}
```

Status mapping: 400 malformed input; 401 unauthenticated; 403 authenticated but action not permitted; 404 missing or out-of-scope resource; 409 duplicate/idempotency/state conflict; 422 semantically invalid transition; 429 rate limited; 500 generic internal error without stack/secret disclosure.

### 8.2 Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/leads` | List leads with cursor pagination and filters |
| POST | `/leads` | Create lead and optional primary contact |
| GET | `/leads/{leadId}` | Read one authorized lead and linked contacts |
| PATCH | `/leads/{leadId}` | Update allowlisted editable fields |
| PATCH | `/leads/{leadId}/assignment` | Owner assigns lead to an active workspace member with reason |
| POST | `/leads/{leadId}/transitions` | Change lead status with reason |
| POST | `/leads/{leadId}/duplicate-check` | Return candidate matches, no automatic merge |
| POST | `/leads/{leadId}/contacts` | Link an existing contact to a lead |
| DELETE | `/leads/{leadId}/contacts/{contactId}` | End a lead/contact relationship without deleting either record |
| POST | `/leads/{leadId}/convert` | Atomic lead-to-client conversion |
| GET | `/clients` | List only authorized clients |
| POST | `/clients` | Create client manually with duplicate check |
| GET | `/clients/{clientId}` | Read authorized client and contact relationships |
| PATCH | `/clients/{clientId}` | Update allowlisted client fields |
| GET | `/contacts` | Search contacts in authorized scope |
| POST | `/contacts` | Create contact |
| PATCH | `/contacts/{contactId}` | Update contact |
| POST | `/clients/{clientId}/contacts` | Link an existing contact to a client |
| POST | `/leads/{leadId}/contacts` | Link an existing contact to a lead |
| DELETE | `/leads/{leadId}/contacts/{contactId}` | End a lead/contact relationship without deleting either record |
| GET | `/clients/{clientId}/access-grants` | Owner lists grants for this client |
| POST | `/workspace/members/{userId}/permission-grants` | Owner grants allowlisted workspace permissions, including lead.convert |
| DELETE | `/workspace/members/{userId}/permission-grants/{grantId}` | Owner revokes one workspace permission grant |
| POST | `/clients/{clientId}/access-grants` | Owner creates a scoped grant |
| DELETE | `/clients/{clientId}/access-grants/{grantId}` | Owner revokes a grant; soft revoke only |
| DELETE | `/clients/{clientId}/contacts/{contactId}` | End relationship (soft close, not delete contact) |
| GET | `/opportunities` | List scoped opportunities |
| POST | `/opportunities` | Create opportunity for qualified lead or client |
| GET | `/opportunities/{opportunityId}` | Read opportunity and stage history |
| PATCH | `/opportunities/{opportunityId}` | Update non-stage fields |
| POST | `/opportunities/{opportunityId}/transitions` | Change stage with reason and preconditions |
| GET | `/activities` | List activities only within authorized parent scope |
| POST | `/activities` | Create activity against exactly one lead, client, contact, or opportunity |
| GET | `/activities/{activityId}` | Read activity if its sole parent is authorized |
| PATCH | `/activities/{activityId}` | Update summary/type/due date; parent cannot be changed |
| POST | `/activities/{activityId}/complete` | Complete activity with actor/time recorded |
| GET | `/audit-events` | Read authorized audit events (owner by default) |

No generic endpoint may accept arbitrary `workspace_id`, `owner_user_id`, role, status, or audit actor fields from the client. Those are server-derived or controlled through dedicated authorized operations.

### 8.3 Representative create-lead contract

Request (closed object; unknown properties rejected):

```json
{
  "companyName": "Example Studio",
  "source": "referral",
  "needSummary": "Needs social media strategy and content production.",
  "primaryContact": {
    "firstName": "Amina",
    "lastName": "Example",
    "email": "amina@example.test",
    "phone": null,
    "jobTitle": "Marketing Manager"
  }
}
```

Normative contract: `ownerUserId` is **not a field** in `POST /leads` and is rejected as an unknown property (`additionalProperties: false`). The server sets `owner_user_id` to the authenticated actor by default. Reassignment is a separate `PATCH /leads/{leadId}/assignment` operation, owner-only in v1, with a closed request object containing required `assigneeUserId` (UUID of an active member in the same workspace) and `reason` (1–1,000 characters); the server records the acting owner separately from the assignee and appends an assignment audit event. The client may never set `created_by`, `workspaceId`, `actorId`, role, audit fields, or owner identity in a create payload.

`POST /leads` field contract: `companyName` required string length 1–200; `source` required enum (`website`, `referral`, `social`, `event`, `outbound`, `other`); `needSummary` optional nullable string max 4,000; `primaryContact` optional object with required `firstName` (1–100), optional `lastName` (0–100), optional nullable valid `email` (max 254), optional nullable raw `phone` (max 50), and optional nullable `jobTitle` (max 120). Empty strings are rejected after trimming; server normalization is authoritative. Unknown properties are rejected.

### 8.4 Representative conversion contract

Request:

```json
{
  "client": {
    "name": "Example Studio",
    "website": "https://example.test"
  },
  "matchExistingClientId": null,
  "createInitialOpportunity": true,
  "opportunity": {
    "name": "Digital marketing engagement",
    "stage": "discovery",
    "amountMinor": null,
    "currency": null,
    "expectedCloseDate": null
  },
  "reason": "Lead qualified and requested a formal discovery."
}
```

The request object is closed (`additionalProperties: false`): `client.name` required string 1–200; `client.website` optional nullable valid HTTPS/HTTP URL max 2,048; `matchExistingClientId` optional nullable UUID; `createInitialOpportunity` required boolean; `opportunity` required only when that flag is true and then must contain `name` (1–200), `stage` enum (`discovery` only for initial conversion), optional nullable non-negative integer `amountMinor`, optional nullable ISO 4217 `currency` (required when amountMinor is non-null), and optional nullable date `expectedCloseDate`; `reason` required string 1–1,000. Unknown fields are rejected. The request cannot select an existing client without a server-returned duplicate candidate and explicit owner-authorized confirmation. The response includes the lead, client, optional opportunity, and conversion event IDs. All records, stage history, audit events, and idempotency result commit or none commit.

### 8.5 Pagination and filtering

- Cursor pagination only; no unbounded list endpoints.
- Maximum page size 100; default 25.
- Filters are allowlisted (status, owner, source, stage, created range, updated range).
- Search is workspace/scoped and rate-limited.
- Sort keys are allowlisted and stable with ID tie-breaker.
- No raw SQL fragments or caller-controlled column names.


### 8.6 Client access and workspace permission grant contracts

**Client access grant creation — POST /clients/{clientId}/access-grants**

Closed request object:
- userId: required UUID; active member of the same workspace; cannot equal actor.
- scopes: required array, 1–9 unique values from the exact client-scope allowlist in Section 7.2; no wildcard and no workspace permissions.
- startsAt: optional nullable UTC timestamp; if present must be >= transaction time.
- expiresAt: optional nullable UTC timestamp; if present must be later than startsAt (or transaction time).
- reason: required string, 1–1,000 characters.
- Reject unknown properties and all server-derived fields (workspaceId, grantedByUserId, status, IDs, audit fields, timestamps).

Authorization: authenticated agency_owner only; CSRF + Idempotency-Key required. Server derives workspace and grantor. All scopes are validated before inserts. One row is inserted per scope within one transaction. A conflict on any row rolls back every row and audit write.

Response: data.grants is an array of objects, one per scope: { id, clientId, userId, scope, status, startsAt, expiresAt }; data.auditEventId identifies the single operation-level audit event. It MUST NOT return a singular grantId for a multi-scope operation. Expected errors: 400 invalid/duplicate/unknown scope; 401 unauthenticated; 403 non-owner/self-grant; 404 client or user outside workspace; 409 active grant conflict or idempotency conflict; 422 invalid time range.

**Client access grant revocation — DELETE /clients/{clientId}/access-grants/{grantId}**

Closed body: { "reason": string(1..1000) }. Owner only. The route verifies grant/client/workspace tuple, sets status='revoked', revoked_at, revoked_by_user_id, and reason; it does not delete. Response returns the revoked grant and audit event ID. Repeated request with same idempotency key replays; a new-key repeated revoke returns persisted revoked state without another audit event. A grant belonging to another client/workspace returns 404. Errors: 400, 401, 403, 404, 409, 500.

**Workspace permission grant — POST /workspace/members/{userId}/permission-grants**

Closed body: { "permissions": ["lead.convert"], "expiresAt": null, "reason": "..." }. permissions is a non-empty unique array drawn only from lead.convert and lead.read.all; expiresAt is optional nullable UTC timestamp; reason is required 1–1,000 characters. Target must be an active Sales or Operator member in the same workspace. No self-grant. Only Owner may grant. Atomic one-row-per-permission behavior and response shape match client grants: data.grants[] plus one audit event ID. Errors: 400 invalid permission; 401; 403; 404; 409; 422.

**Workspace permission revocation — DELETE /workspace/members/{userId}/permission-grants/{grantId}**

Closed body: { "reason": string(1..1000) }. Owner only. Soft-revokes exactly one matching permission grant, with actor/time/reason and audit event. Next request must deny the permission. Repeated revoke is idempotent. Errors: 400, 401, 403, 404, 409, 500.

### 8.7 Activity API contract and parent integrity

Activities may be attached to exactly one parent: Lead, Client, Contact, or Opportunity. This is a v0.3 design extension; it supersedes the earlier three-parent draft definition.

**Create — POST /activities**

Closed body:
- parent: required discriminated object. For lead/client/opportunity: {type, id: UUID}. For contact: {type:"contact", id: contact UUID, clientId: client UUID}; clientId is a relationship context, not a second parent. The server stores it as context_client_id.
- type: required enum note | call | meeting | email_record | follow_up.
- summary: required string 1–4,000 characters.
- dueAt: optional nullable UTC timestamp.
- reason: optional nullable string max 1,000 for sensitive/manual correction context.
- Unknown fields and caller-supplied workspace, actor, creator, completion, audit, or parent-FK columns are rejected.

The server derives workspace, creator, and exactly one FK column. Parent must exist in the same workspace and be authorized for activity.create. For a Contact parent, clientId is mandatory; the referenced contact/client pair must have a current client_contacts relationship, and the actor must have activity scope for that exact client; otherwise return 404. The server stores context_client_id but counts only contact_id as the primary parent. Create, audit event, and idempotency record commit atomically. Response returns {id, parent, type, summary, dueAt, completedAt:null, createdBy, createdAt, version}; Contact parent responses include the relationship context clientId.

**Update — PATCH /activities/{activityId}**

Closed body allows only optional type, summary, and dueAt; at least one must be present. type is the same enum; summary 1–4,000; dueAt nullable UTC timestamp. Parent, context client, workspace, creator, completion fields, and audit fields are immutable. Requires If-Match version; stale version returns 409. Actor must have activity.update_own and be creator, or Owner. Response returns updated resource/version and audit ID.

**Complete — POST /activities/{activityId}/complete**

Closed body: { "completed": true } (required literal true) and optional reason max 1,000. Completion is a one-way v1 action; duplicate completion returns existing completed state without a second audit event. Server derives completed_at and completed_by_user_id. Parent scope is re-authorized at request time. Errors include 400 invalid body, 401, 403, 404, 409 stale/already transitioned state, and 422 invalid state.

**Read/list:** GET operations re-authorize the parent on every request. Contact activities are visible only while a current authorized client relationship exists. Parent is immutable; moving an activity means create a new activity and close/archive the old one through a separately audited workflow.

Database invariant:

~~~sql
CHECK (
  (lead_id IS NOT NULL) +
  (client_id IS NOT NULL) +
  (contact_id IS NOT NULL) +
  (opportunity_id IS NOT NULL) = 1
)
~~~

Each primary parent FK is composite with workspace_id. For a Contact parent, context_client_id is also a composite workspace FK to clients; a trigger and the write transaction verify that a current client_contacts row exists for (workspace_id, context_client_id, contact_id). A CHECK requires context_client_id IS NOT NULL exactly when contact_id IS NOT NULL, and requires it NULL for other parent types. Parent changes are rejected at both API and repository layer.

### 8.8 Mutation endpoint contract catalogue

This catalogue is normative with Sections 8.1–8.7. Every endpoint below requires a verified session, HTTPS except loopback-only local development, CSRF validation for cookie sessions, a 16–128 printable-ASCII Idempotency-Key, closed JSON schema (additionalProperties:false), workspace/record authorization, and an atomic audit write. All actor/workspace/role/status/audit/timestamp/version fields are server-derived unless explicitly stated. UUIDs are canonical UUID strings. Strings are trimmed before length checks; whitespace-only values are invalid. All timestamps are UTC ISO 8601. All update endpoints require If-Match/version and return 409 on stale versions.

| Method + path | Request schema (required; optional/nullability) | Authorization and server-derived fields | Success response | Endpoint-specific errors / audit |
|---|---|---|---|---|
| POST /leads | companyName string 1–200; source enum website/referral/social/event/outbound/other; optional nullable needSummary max 4000; optional primaryContact with firstName 1–100, optional lastName 1–100, optional nullable email max 254, optional nullable phone max 50, optional nullable jobTitle max 120 | Owner/Sales/Operator active member; actor becomes owner_user_id and created_by; caller cannot set owner/workspace/actor | data.lead + requestId | 400 validation; 401; 403; 409 duplicate; audit lead.created |
| PATCH /leads/{leadId} | At least one of companyName 1–200, source enum, nullable needSummary max 4000, nullable nextFollowUpAt UTC, qualificationOutcome enum; no status/owner fields | Owner or assigned Sales/Operator with lead visibility; server derives updater/version | Updated lead + version | 400; 401; 403/404; 409 stale; audit lead.updated |
| PATCH /leads/{leadId}/assignment | assigneeUserId UUID required; reason 1–1000 required | Owner only; target active same-workspace member; server derives assigning actor | Lead assignment + audit ID | 400; 401; 403; 404; 409; audit lead.assigned |
| POST /leads/{leadId}/transitions | toStatus enum from lifecycle; reason 1–1000 required; optional nullable nextReviewAt UTC for nurture; optional nullable disqualificationCode enum when disqualified | Owner or assigned Sales/Operator; transition matrix enforced server-side; converted status cannot be set here | Updated lead + transition ID | 400; 401; 403/404; 409 invalid current state; 422 missing qualification/nurture/disqualification data; audit lead.status_changed |
| POST /leads/{leadId}/convert | Closed schema in Section 8.4: client name 1–200, optional nullable URL max 2048, optional nullable verified duplicate candidate UUID, required createInitialOpportunity boolean, conditional opportunity object, reason 1–1000 | Owner intrinsically; Sales/Operator require active lead.convert AND visibility via assignment or lead.read.all; rechecked inside transaction. Client roles denied | Lead, client, optional opportunity, conversion/audit IDs | 400; 401; 403; 404; 409 already converted/duplicate/idempotency; 422 not qualified or unresolved match; audit lead.converted + client/opportunity events |
| POST /clients | name 1–200; optional nullable website URL max 2048; optional nullable registrationIdentifier max 100 | Owner or explicitly delegated Operator/Sales client-create permission; creator/workspace derived | Client + version | 400; 401; 403; 409 duplicate candidate; audit client.created |
| PATCH /clients/{clientId} | At least one of name 1–200, nullable website URL, nullable registrationIdentifier max 100, status enum active/archived; no workspace/owner fields | Owner or client grant client.update_profile; If-Match required | Client + version | 400; 401; 403/404; 409 stale; audit client.updated / client.archived |
| POST /contacts | firstName 1–100; optional lastName 1–100; optional nullable email max 254; optional nullable phone max 50; optional nullable jobTitle max 120 | Owner, or authorized Sales/Operator within workspace; client roles cannot create unattached workspace contacts; workspace/normalized fields derived | Contact + version | 400; 401; 403; 409 normalized email duplicate; audit contact.created |
| PATCH /contacts/{contactId} | At least one of firstName 1–100, lastName 1–100, nullable email max 254, nullable phone max 50, nullable jobTitle max 120 | Owner or actor with authorized contact scope through at least one current client relationship; If-Match required | Contact + version | 400; 401; 403/404; 409 stale/email duplicate; audit contact.updated |
| POST /clients/{clientId}/contacts | contactId UUID required; relationshipTitle optional nullable max 120; isPrimary optional boolean default false; isBillingContact optional boolean default false; validFrom optional nullable UTC (must not be future) | Owner or contact.link grant; contact/client same workspace; server derives relationship ID/actor | Relationship + version | 400; 401; 403/404; 409 active pair/primary/temporal overlap; audit client.contact_linked |
| POST /leads/{leadId}/contacts | contactId UUID required; relationshipType enum decision_maker/billing/technical/other; isPrimary optional boolean default false | Owner or assigned Sales/Operator with lead visibility; Contact and Lead same workspace; actor/time derived | Lead-contact relationship + audit ID | 400; 401; 403/404; 409 duplicate link; audit lead.contact_linked |
| DELETE /leads/{leadId}/contacts/{contactId} | reason 1–1000 required | Owner or assigned Sales/Operator with lead visibility; end relationship only | Ended lead-contact relationship + audit ID | 400; 401; 403/404; 409 not linked; audit lead.contact_unlinked |
| DELETE /clients/{clientId}/contacts/{contactId} | reason 1–1000 required; If-Match required | Owner or contact.link grant; closes current relationship, does not delete contact | Closed relationship + audit ID | 400; 401; 403/404; 409 stale/not-current; audit client.contact_unlinked |
| POST /opportunities | leadId UUID XOR clientId UUID; name 1–200; stage enum initial qualification/discovery; optional nullable amountMinor non-negative integer; optional nullable currency ISO 4217 required if amountMinor set; optional nullable expectedCloseDate YYYY-MM-DD | Owner or authorized Sales/Operator; referenced parent visible and same workspace; creator/owner derived | Opportunity + initial stage history | 400; 401; 403/404; 409 duplicate/state; 422 invalid amount/currency; audit opportunity.created |
| PATCH /opportunities/{opportunityId} | At least one of name 1–200, nullable non-negative amountMinor, nullable currency ISO 4217, nullable expectedCloseDate, nullable closedReason 1–1000; stage cannot be patched | Owner or assigned Sales/Operator with opportunity scope; If-Match required | Opportunity + version | 400; 401; 403/404; 409 stale; audit opportunity.updated |
| POST /opportunities/{opportunityId}/transitions | toStage enum from Section 4.3; reason 1–1000; optional nullable approvalReference max 200 | Owner may finalize/reopen terminal states; Sales/Operator may propose non-terminal transitions only; all checks in transaction | Opportunity + stage-history ID | 400; 401; 403; 404; 409 invalid from-stage; 422 missing reason/approval; audit opportunity.stage_changed |
| POST /activities | Exact schema in Section 8.7; one discriminated parent; type enum; summary 1–4000; optional nullable dueAt | Authorized parent scope; creator/workspace derived | Activity + version | 400; 401; 403/404; 409 parent relationship changed; audit activity.created |
| PATCH /activities/{activityId} | Optional type, summary 1–4000, nullable dueAt; at least one; parent immutable | Creator with activity.update_own or Owner; If-Match required | Activity + version | 400; 401; 403/404; 409 stale; audit activity.updated |
| POST /activities/{activityId}/complete | completed literal true; optional nullable reason max 1000 | Authorized parent scope; actor/time derived | Completed Activity + audit ID | 400; 401; 403/404; 409 already completed; audit activity.completed |
| POST /clients/{clientId}/access-grants | userId UUID; scopes unique array 1–9; optional nullable startsAt/expiresAt; reason 1–1000 | Owner only; target active member; no self-grant; one row/scope in one transaction | grants[] + one auditEventId | 400; 401; 403; 404; 409 any active duplicate rolls back all; 422 invalid date; audit client_access.granted |
| DELETE /clients/{clientId}/access-grants/{grantId} | reason 1–1000 | Owner only; soft revoke exactly one grant | Revoked grant + audit ID | 400; 401; 403; 404; 409; audit client_access.revoked once |
| POST /workspace/members/{userId}/permission-grants | permissions unique array from lead.convert/lead.read.all; optional nullable expiresAt; reason 1–1000 | Owner only; target active Sales/Operator; no self-grant; one row/permission atomically | grants[] + one auditEventId | 400; 401; 403; 404; 409; audit workspace_permission.granted |
| DELETE /workspace/members/{userId}/permission-grants/{grantId} | reason 1–1000 | Owner only; soft revoke one matching grant | Revoked grant + audit ID | 400; 401; 403; 404; 409; audit workspace_permission.revoked |

For every operation, the common error envelope in Section 8.1 applies. The table's endpoint-specific codes are additional refinements, not a replacement. Responses never echo secrets or caller-supplied actor/workspace claims. List and GET operations use cursor pagination (max 100, default 25) and apply the same authorization predicates as mutations.

### 8.9 Atomicity, optimistic concurrency, and state transitions

- Domain mutation, all dependent relationship rows, stage history, audit event(s), and idempotency response are committed in one SQLite transaction. No network call or event publication occurs inside the transaction.
- A multi-scope grant is all-or-nothing. A conversion is all-or-nothing. A Contact link/unlink and its audit are all-or-nothing. A stage transition and stage-history row are all-or-nothing.
- All updates use optimistic version checks plus a short BEGIN IMMEDIATE write transaction. A zero-row versioned update is 409 CONCURRENT_MODIFICATION; do not silently overwrite.
- The idempotency record is reserved and finalized in the same transaction as the mutation. Same actor/workspace/method/normalized route/key and same canonical body hash replays the stored response. Same scoped key with a different canonical body hash is 409. Because method and normalized route are part of the key scope, reuse of the same textual key on a different route is an independent idempotency scope and cannot replay a response across routes. Concurrent requests with same key serialize; exactly one mutation commits.
- A request that fails validation or authorization creates no domain mutation. Security-denial audit events may be written in a separate minimal transaction without leaking target existence; they do not reserve a successful idempotency result.
- Outbox events, if introduced later, are inserted transactionally and delivered only after commit. No current runtime event is assumed.

### 8.8 Common write semantics

Every mutating route uses the common idempotency contract in Section 8.1. `ownerUserId` and `workspaceId` are not accepted on any public CRM payload. Actor IDs are always server-derived. Assignment targets, grant subjects, and parent IDs are references, not proof of permission; each is validated against active workspace membership and required grant/role in the same transaction as the write.

## 9. Audit, integrity, and privacy

Audit events are append-only through the application layer. Record at minimum:

- authentication success/failure, session revoke, membership/role changes, first-owner bootstrap and owner recovery;
- client access grant create/revoke/expiry and denied grant checks; workspace permission grant/revoke and denied lead.convert checks;
- lead create/update/status transition/conversion;
- duplicate candidate resolution and manual link decisions;
- client/contact create/update/link/unlink/archive;
- opportunity create/update/stage transition/win/loss;
- denied access to sensitive CRM records;
- export, retention, and restore administration events.

Each event stores actor identity/type, workspace, action, entity, entity ID, timestamp, correlation/request ID, reason, and minimal before/after snapshots. Passwords, session tokens, API keys, credentials, and unnecessary sensitive personal data must never enter audit JSON.

Application repositories must reject updates to audit and stage-history records. SQLite triggers may add defense-in-depth against UPDATE/DELETE, but application-level append-only behavior and backup controls remain required.

Personal data collection must be purpose-limited to lead qualification and client relationship management. Consent and communication preferences are represented as explicit fields when required by the channel/purpose; no outbound messaging or integration is included in this milestone.

## 10. SQLite migration compatibility

### 10.1 Migration strategy

- Keep the existing SQLite database file and migration runner.
- Do not rewrite or rename the existing `reviews` or `idempotency_keys` tables.
- Add CRM tables through a new sequential migration after the complete current migration inventory has been verified. Migration 001 is confirmed; the next version number is intentionally not hard-coded here.
- Use additive DDL, explicit foreign keys, CHECK constraints, and indexes.
- Each migration is applied in its own transaction and recorded in `schema_migrations`.
- Do not use destructive table rebuilds in the first CRM migration unless an independently reviewed compatibility plan requires them.
- Before migration: create and verify a backup; record DB path, file size, SHA-256, schema version, and application commit.
- After migration: run `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, schema assertions, existing review tests, and CRM acceptance tests.
- Migration failure must roll back without altering the prior usable database.

### 10.2 Existing storage behavior and implications

The current store loads the database file into sql.js memory, applies migrations, and persists exported bytes through a temporary file, fsync, and rename. It also uses a process lock and enables foreign keys. CRM design must preserve these behaviors and test their interaction with the larger database.

The current review store retains at most 200 review rows and prunes linked idempotency rows through cascading deletion. CRM records, audit events, conversion idempotency, client grants, and stage history must not inherit that retention policy. CRM retention requires a separate policy and must never silently prune business history.

Grant integrity indexes/constraints required at implementation: composite foreign keys `(workspace_id, client_id)` to clients and `(workspace_id, subject_user_id)` to active workspace membership (or an equivalent trigger/transactional membership check if SQLite cannot express the intended membership predicate); foreign keys for grant/revoke actors; `CHECK(scope_key IN (...))`; `CHECK(status IN ('active','revoked','expired'))`; and a partial unique index preventing duplicate active grants for the same workspace/client/subject/scope. Membership suspension must deny all grants immediately without deleting their audit history.

### 10.3 SQLite-specific safeguards

- Enable and verify `PRAGMA foreign_keys = ON` for every database connection.

- Enforce the following partial unique grant indexes and scope/status checks in the migration:

~~~sql
CREATE UNIQUE INDEX ux_client_access_grant_active
ON client_access_grants(workspace_id, client_id, subject_user_id, scope_key)
WHERE status = 'active';

CREATE UNIQUE INDEX ux_workspace_permission_grant_active
ON workspace_permission_grants(workspace_id, subject_user_id, permission_key)
WHERE status = 'active';

CHECK (scope_key IN ('client.read','client.update_profile','contact.read','contact.link',
                     'activity.read','activity.create','activity.update_own',
                     'opportunity.read','opportunity.propose_transition'));

CHECK (permission_key IN ('lead.convert','lead.read.all'));
CHECK (status IN ('active','revoked','expired'));
CHECK (expires_at IS NULL OR expires_at > created_at);
CHECK (valid_to IS NULL OR valid_to > valid_from);
CHECK (is_primary IN (0,1) AND is_billing_contact IN (0,1));
CHECK ((lead_id IS NOT NULL) + (client_id IS NOT NULL) +
       (contact_id IS NOT NULL) + (opportunity_id IS NOT NULL) = 1);
CHECK ((contact_id IS NOT NULL) = (context_client_id IS NOT NULL)); -- Activity contact scope context
CHECK ((lead_id IS NOT NULL) + (client_id IS NOT NULL) = 1); -- opportunities
~~~

The migration must also define BEFORE INSERT and BEFORE UPDATE overlap triggers for client_contacts. Representative executable trigger structure (repeat for UPDATE while excluding OLD.id) is:

~~~sql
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
~~~

UPDATE trigger excludes the row being updated with existing.id <> OLD.id. The primary-overlap guard uses the same predicates, adds existing.is_primary = 1 AND NEW.is_primary = 1, and scopes by workspace_id/client_id. An Activity Contact-context trigger rejects INSERT/UPDATE when no current client_contacts row exists for (workspace_id, context_client_id, contact_id). Trigger failures use stable application error mapping; SQLite text is not exposed to clients.


- Use explicit transactions for conversion, stage transitions, and multi-row relationship changes.
- Use indexes for every workspace/client-scoped list and foreign-key lookup.
- Keep write transactions short; do not perform network calls inside them.
- Enforce single-writer process ownership using the existing process lock or a reviewed replacement.
- Document that sql.js is an in-memory SQLite engine persisted by whole-file export; do not claim WAL behavior unless the storage engine is changed and tested.
- Evaluate database growth and full-export cost before high-volume production use.


## 11. Backup, restore, and recovery requirements

These are normative design requirements, not evidence that backup/restore is already operational.

### 11.1 SQLite backup and restore controls

1. Backup captures a consistent SQLite snapshot while the application owns the exclusive process lock. Record DB path, byte size, schema version, application commit, creation timestamp, and SHA-256 in a signed/controlled manifest.
2. Write to a temporary file, fsync file and containing directory where supported, then atomically rename. At least one verified copy must be outside the primary database directory and outside the ordinary backup rotation set used for the security anchor.
3. Verify every backup by reopening a copy and running PRAGMA integrity_check, PRAGMA foreign_key_check, migration/schema assertions, and sample row-count checks. Record raw output and exit code.
4. Restore only into an isolated path. Never overwrite the only live database as the first restore test. Record source hash, restored hash, schema version, migration state, integrity results, sample counts, and operator identity.
5. Define numerical RPO/RTO with the Agency Owner before production readiness; none is invented here.
6. Restore operations require an explicit maintenance window, exclusive process lock, validated source manifest, and a security-anchor comparison before the restored DB can serve authenticated traffic.
7. A restored database with security generation lower than the authoritative external anchor is quarantined. It must not accept authenticated traffic or allow login/recovery using state from the stale DB until reconciliation completes.

### 11.2 Monotonic security anchor and owner recovery protocol

**Threat:** restoring an SQLite backup created before a successful owner recovery could resurrect a previously consumed recovery secret and restore session rows whose revocation state predates the recovery. A security generation stored only in SQLite is insufficient because restoring the file also rolls that value back.

**Required design:** a monotonic security anchor MUST exist outside the SQLite database and outside every backup/snapshot rollback domain that can restore the SQLite file. The anchor is a separate trust domain, not a normal database table and not included in SQLite backup. Preferred implementation is a hardware-backed monotonic counter (for example, TPM-backed NV state) with OS access controls. If the deployment cannot provide a hardware monotonic anchor, it must use a separately held, independently protected signed checkpoint maintained by the Agency Owner/offline administrator; the application must fail closed if it cannot prove that checkpoint is current. A normal file copied alongside SQLite or stored in the same restorable volume is not an acceptable anchor. Exact platform adapter and key custody require a separate security ADR before implementation.

Anchor state minimally contains:
- installation/workspace identity;
- monotonically increasing integer security_generation;
- last committed recovery operation ID;
- anchor update timestamp and integrity/authenticity proof.

Each session row and recovery-secret record is bound to a security_generation. A session is valid only when its generation equals the authoritative anchor generation, it is not revoked, and it is unexpired. A recovery secret is valid only when its generation equals the anchor generation and it is unused/unexpired. The secret hash alone never overrides a generation mismatch.

**Recovery protocol (two-phase, fail-closed):**

1. Acquire exclusive application/process lock; stop or reject all authenticated requests; verify SQLite integrity and a pre-recovery backup.
2. Verify the current recovery secret against the DB record and confirm its generation equals the external anchor.
3. Generate a unique recovery operation ID. Atomically advance the external anchor generation by exactly one and persist the operation ID. This invalidates every old session and every recovery secret from the previous generation, even if the process crashes before SQLite commit.
4. In one SQLite transaction: rotate the Owner password hash; set all sessions revoked; set the consumed recovery secret used; create a new one-time recovery secret bound to the new generation; update the DB generation mirror; append recovery audit event and recovery operation record. Commit.
5. Display the new recovery secret once on the local TTY only; never log it. Verify SQLite generation mirror equals the anchor and run integrity/foreign-key checks.
6. If the process crashes after step 3 but before step 4, all prior sessions/secrets remain invalid because their generation is stale. The application remains locked in recovery-pending mode. Resume only the same recovery operation ID under host control; do not decrement/reset the anchor. If the DB transaction cannot be completed, restore only a pre-recovery backup into quarantine, then reconcile forward to the current anchor generation with a newly authorized break-glass operation. Never roll the anchor backwards.
7. A restore of any backup whose DB generation is less than the anchor is quarantined. The old recovery secret may physically exist in that backup, but its generation is stale and cannot authenticate or recover. All sessions in that backup have stale generations and are invalid regardless of their persisted revoked_at fields. Before reopening, the owner/admin must complete forward reconciliation that rotates credentials, invalidates all pre-anchor sessions, consumes/replaces recovery material, records a restore/reconciliation audit event, and proves DB generation equals anchor.

**Restore acceptance rule:** a database restore is not complete merely because SQLite integrity checks pass. Security-generation reconciliation is mandatory. If the anchor is unavailable, corrupt, lower than expected, or cannot be authenticated, deny all remote and local application sessions; require host-level break-glass review. There is no automatic fallback to the database generation.

### 11.3 Audit and recovery event requirements

Record append-only events: owner.bootstrap.started, owner.bootstrap.completed, owner.recovery.started, owner.recovery.anchor_advanced, owner.recovery.completed, owner.recovery.aborted, database.restore.started, database.restore.quarantined, database.restore.reconciled, and security.anchor.validation_failed. Include operation ID, old/new generation, actor type, host identity reference, timestamp, backup hash, and outcome. Never record password, recovery secret, token, or secret hash. Anchor advancement itself must be independently auditable outside the rollback-prone SQLite file.

### 11.4 Operational evidence — explicitly separate from design and CI

The following remain OPEN / NOT VERIFIED unless separate raw evidence is attached. This V0.3.0 document update and GitHub CI do not close them:

| Operational item | Required evidence | Current status |
|---|---|---|
| Windows sync baseline | Local git status, git rev-parse HEAD, git rev-parse origin/main, and protected-file SHA-1 | OPEN — no current Windows evidence available in this task |
| PID 11556 / Port 4181 | Current process ownership and listening-port output, with timestamp | OPEN — no current host process evidence available |
| SQLite backup verification | Backup manifest, SHA-256, integrity/foreign-key output | OPEN — no backup artifact or verification output available |
| Fast-forward sync to d00f80bd839f5c801cbb2f708d8973d04b06cc3c | Local and remote commit identities plus fast-forward result | OPEN — no current local sync evidence available |
| Backup/restore integrity | Isolated restore output, source/restored hashes, row counts, generation reconciliation | OPEN — no restore drill evidence available |

No operational result is inferred from the document commit, CI, or prior status text. The protected local file .local-preserve/councils.ts is outside this task and remains untouched.

## 12. Acceptance-test specification for ITRB

These are required tests for a later implementation; none is claimed as run. CRM-A01–CRM-A46 are retained unless an explicit superseding scenario is listed. CRM-A47 onward add V0.3.0 transport, conversion authorization, contact temporal integrity, atomic grant cardinality, complete mutation contracts, and rollback-resistant recovery coverage.

| ID | Scenario | Expected result |
|---|---|---|
| CRM-A01 | Unauthenticated request to every CRM endpoint | 401; no data disclosed |
| CRM-A02 | Authenticated user without workspace membership | 403/404; no data disclosed |
| CRM-A03 | User guesses another client's ID | 404; no record or metadata leak |
| CRM-A04 | User supplies a forged workspace/actor/role field | Server ignores/rejects it; trusted context remains authoritative |
| CRM-A05 | Client contributor attempts opportunity stage update | 403; audit denial |
| CRM-A06 | Owner lists clients | Only current workspace clients returned |
| CRM-A07 | Sales lists assigned opportunities | Only authorized assigned/scoped records returned |
| CRM-A08 | Create lead with normalized duplicate email | 409 or duplicate-candidate response; no second lead |
| CRM-A09 | Similar company name but different contact/domain | Candidate warning only; no automatic merge |
| CRM-A10 | Convert qualified lead | Client/contact links and lead conversion commit atomically |
| CRM-A11 | Convert unqualified lead | 422; no partial records |
| CRM-A12 | Repeat conversion with same idempotency key/body | Same response; one client only |
| CRM-A13 | Reuse idempotency key with different body | 409; no mutation |
| CRM-A14 | Two concurrent conversion attempts | Exactly one succeeds; no duplicate client |
| CRM-A15 | Convert lead with unresolved high-confidence client match | Blocked pending explicit resolution |
| CRM-A16 | Transition opportunity to won without required approval/reason | 422/403; no stage update |
| CRM-A17 | Valid stage transition | Current stage and append-only history commit together |
| CRM-A18 | Attempt update/delete of audit or stage history | Rejected |
| CRM-A19 | Cross-workspace contact/client relationship insert | Foreign-key or repository constraint rejects it |
| CRM-A20 | Migration from current database containing review records | Review rows and idempotency behavior preserved |
| CRM-A21 | Migration fails midway | Transaction rollback; previous database remains usable |
| CRM-A22 | SQLite integrity and foreign-key checks after migration | Both pass |
| CRM-A23 | Backup and isolated restore drill | Restored DB passes integrity and record-count verification |
| CRM-A24 | Crash/failure during persistence | No partially written primary DB; recovery procedure succeeds |
| CRM-A25 | CRM record retention operation | Does not apply review store's 200-row pruning to CRM/audit tables |
| CRM-A26 | Audit event contains sensitive credential-shaped values | Values are redacted/not stored |
| CRM-A27 | Pagination boundary and invalid sort/filter | Bounded result; invalid filter rejected |
| CRM-A28 | Existing review API and test suite regression | Existing behavior and tests remain passing |
| CRM-A29 | Client user has active grant for one client and attempts another | First client allowed only for granted scope; second client denied and not enumerable |
| CRM-A30 | Owner revokes active client grant during a session | Next request is denied immediately; stale session/UI claims cannot retain access |
| CRM-A31 | Grant expires without a cleanup job running | Authorization denies access based on `expires_at`; cleanup job is not required |
| CRM-A32 | Non-owner attempts grant create/revoke or self-grant | 403; no grant mutation; denial audit event |
| CRM-A33 | Concurrent first-owner bootstrap attempts | Exactly one owner is created; all other attempts fail closed |
| CRM-A34 | Bootstrap is attempted after owner exists or state is complete | CLI refuses; no credential or membership changes |
| CRM-A35 | Owner recovery with invalid/expired/used secret | Recovery denied; existing sessions and owner credentials unchanged |
| CRM-A36 | Valid offline owner recovery | Secret consumed once, password rotated, all sessions revoked, audit event committed |
| CRM-A37 | `POST /leads` includes `ownerUserId` or actor/workspace fields | 400 validation error; server-derived actor remains authoritative |
| CRM-A38 | Idempotency key reused with a changed body on the same workspace/actor/method/route scope | 409; no second mutation; same textual key on a different route is a separate scope and never replays across routes |
| CRM-A39 | Concurrent same-key writes | One mutation commits; other receives original response or deterministic in-progress result |
| CRM-A40 | Create Activity with no parent or two parent references | Rejected by API and database CHECK; no row created |
| CRM-A41 | Activity references a parent in another workspace | Composite FK/repository authorization rejects insert |
| CRM-A42 | Activity parent is changed through PATCH | 400/422; parent remains unchanged |
| CRM-A43 | Activity read after parent grant revoked | 404/403 according to non-enumeration policy; no activity data disclosed |
| CRM-A44 | Bootstrap CLI receives password in argv/env or is run remotely | CLI rejects unsafe invocation; no secret is logged or persisted in plaintext |
| CRM-A45 | Recovery CLI runs without exclusive lock or verified backup | Recovery aborts before credential/session mutation |
| CRM-A46 | Owner recovery succeeds then old recovery secret is reused | Second recovery is denied; no credential/session changes |

| CRM-A47 | Sales member without lead.convert calls conversion for an assigned qualified lead | 403; no client/opportunity/lead mutation; denial audit event |
| CRM-A48 | Sales member has lead.convert but lead is not assigned and no lead.read.all exists | 404/403 non-enumeration denial; no mutation |
| CRM-A49 | Owner grants lead.convert to eligible Sales member | One workspace permission grant and audit event commit; no client grant is created |
| CRM-A50 | Owner revokes lead.convert while Sales session remains active | Next conversion request denied; session/UI claims do not preserve permission |
| CRM-A51 | Client grant exists but actor has no lead visibility/conversion permission | Lead remains invisible and conversion denied |
| CRM-A52 | Non-local HTTP request includes forged X-Forwarded-Proto: https from untrusted peer | Request rejected; no session authenticated |
| CRM-A53 | Trusted proxy terminates TLS with valid configured peer and canonical HTTPS header | Request accepted only through trusted proxy path; cookie has Secure/HttpOnly/SameSite policy |
| CRM-A54 | Deployed request has missing/invalid proxy trust configuration or ambiguous forwarded chain | Fail closed; authenticated route unavailable |
| CRM-A55 | Attempt to authenticate over private LAN HTTP | Rejected; loopback exception does not apply |
| CRM-A56 | Multi-scope client grant contains one invalid or duplicate scope | Entire transaction rolls back; zero grant rows and no success audit event |
| CRM-A57 | Valid multi-scope client grant creates N scopes | Exactly N grant rows, response has N grant objects, one operation audit event |
| CRM-A58 | Grant creation response is inspected for singular grantId ambiguity | Contract returns grants[]; no singular grant identifier is used for batch creation |
| CRM-A59 | Revoke one grant from a multi-scope grant set | Only that scope row is soft-revoked; remaining scopes stay active; one revoke audit event |
| CRM-A60 | Duplicate active client grant for one requested scope causes conflict | Entire multi-scope grant operation rolls back atomically |
| CRM-A61 | Insert two active client-contact relationships for same workspace/client/contact | Partial unique index rejects second current row |
| CRM-A62 | Insert two active primary contacts for one client | Partial unique index rejects second current primary |
| CRM-A63 | Insert overlapping historical relationship intervals for same client/contact | Trigger/transaction guard rejects overlap |
| CRM-A64 | Insert adjacent half-open intervals where old valid_to equals new valid_from | Allowed; intervals do not overlap |
| CRM-A65 | Set valid_to equal to or earlier than valid_from | Rejected by CHECK/trigger; no mutation |
| CRM-A66 | Concurrent writers attempt conflicting contact relationship/primary updates | BEGIN IMMEDIATE plus index/trigger allows at most one; other receives 409 |
| CRM-A67 | PATCH Contact/relationship with stale If-Match version | 409 CONCURRENT_MODIFICATION; current data unchanged |
| CRM-A68 | Activity is created against a Contact without an active same-workspace client relationship | Rejected; no activity row |
| CRM-A69 | Activity request supplies zero or multiple parent types including Contact | API validation and four-parent SQL CHECK reject it |
| CRM-A70 | Every mutating endpoint receives an unknown field or client-supplied actor/workspace field | 400; no mutation; trusted actor remains server-derived |
| CRM-A71 | Every mutating endpoint omits Idempotency-Key or sends malformed key | 400; no mutation |
| CRM-A72 | Conversion request passes client-scoped grant but lacks workspace lead.convert permission | Denied; client grant cannot satisfy conversion permission |
| CRM-A73 | Restore a backup created before successful Owner recovery | DB quarantined because generation < external anchor; prior recovery secret and old sessions remain invalid |
| CRM-A74 | External monotonic anchor is unavailable or fails authenticity check | All authenticated access denied; no fallback to SQLite generation |
| CRM-A75 | Crash after anchor advances but before SQLite recovery transaction commits | Old sessions/secrets invalid by generation; system remains recovery-pending and resumes forward only |
| CRM-A76 | Restore backup where SQLite revoked_at fields predate Owner recovery but generation is stale | Every session denied due generation mismatch regardless of persisted revoked fields |
| CRM-A77 | Restore reconciliation completes | DB generation equals anchor; credentials/recovery secret rotated; all pre-anchor sessions invalid; audit event recorded |
| CRM-A78 | Every mutation endpoint is validated against its documented request/response/error contract | Contract tests confirm required/optional/nullability/enums/limits/server-derived fields/authorization/idempotency/audit mapping |
| CRM-A79 | Grant/permission revocation races with protected mutation | Transaction-time authorization prevents stale grant use; either mutation precedes revocation or denial follows it deterministically |
| CRM-A80 | Client role attempts any Lead endpoint | Denied with no lead metadata disclosure and security denial audit event |

### 12.1 Required evidence bundle

Before ITRB can mark implementation accepted, provide:

- exact commit SHA and migration file names;
- migration stdout/stderr and exit codes;
- raw test output for each test ID or mapped test suite;
- database schema version before/after;
- `PRAGMA integrity_check` and `PRAGMA foreign_key_check` outputs;
- backup and restore manifest with SHA-256;
- authorization negative-test evidence, including cross-client and cross-workspace attempts;
- CI results on supported operating systems;
- explicit list of tests not run and residual risks.


### 12.2 ITRB finding traceability — V0.3.0 self-assessment

Statuses below describe completeness of this document submission only. They are not an ITRB closure decision, implementation verification, or security certification. Evidence points to normative sections and scenario IDs.

| Finding ID | Previous Status | V0.3.0 Status | Document Section | Evidence |
|---|---|---|---|---|
| CRM-001 | PARTIALLY RESOLVED | RESOLVED | 4.2, 7.2–7.4, 7.6, 8.4, 8.8 | Exact lead.convert identifier; owner-issued workspace permission; lead visibility predicates; deny-by-default and revoke semantics; CRM-A47–A52, A72 |
| CRM-002 | PARTIALLY RESOLVED | RESOLVED | 7.1, 11.2–11.3 | Offline bootstrap/recovery, one-time secret lifecycle, generation binding, session invalidation; CRM-A33–A36, A44–A46, A73–A77 |
| CRM-003 | PARTIALLY RESOLVED | RESOLVED | 8.1–8.5, 8.8–8.9 | Trusted actor derivation, closed schemas, uniform idempotency, endpoint-level authorization/validation/errors/audit; CRM-A37–A39, A70–A71, A78 |
| CRM-004 | PARTIALLY RESOLVED | RESOLVED | 6.1–6.2, 8.2, 8.7–8.9 | Four-parent Activity cardinality, composite FKs, Contact relationship rule, immutable parent, update/delete semantics; CRM-A40–A43, A68–A69 |
| CRM-005 | RESOLVED | RESOLVED | 1, 14 | CRM-DEC-09 preserved; no milestone reordering or combining |
| CRM-006 | NEW | RESOLVED | 4.2, 7.2–7.6, 8.2, 8.4, 8.8 | Conversion permission, grantor, eligible roles, lead visibility, transactional authorization, revocation/audit; CRM-A47–A52, A72, A79 |
| CRM-007 | NEW | RESOLVED | 7.1, 8.1 | Non-local HTTPS, loopback exception, cookie flags, trusted proxy allowlist and forwarded-header rules; CRM-A52–A55 |
| CRM-008 | NEW | RESOLVED | 8.2–8.9 | Mutation endpoint catalogue with request fields, required/optional/nullability, enums, limits, actor, authorization, idempotency, response, errors, audit; CRM-A70–A71, A78 |
| CRM-009 | NEW | RESOLVED | 6.1–6.2, 8.8–8.9, 10.3 | Partial unique index SQL, predicates, NULL semantics, half-open intervals, overlap triggers, BEGIN IMMEDIATE, optimistic concurrency; CRM-A61–A67 |
| CRM-010 | NEW | RESOLVED | 6.1, 7.3, 8.6, 8.8–8.9 | One row per scope; atomic batch creation; grants[] response; single-row revoke semantics; audit/idempotency; CRM-A56–A60 |
| CRM-011 | NEW | RESOLVED | 7.1, 11.1–11.4 | External monotonic anchor, generation-bound secrets/sessions, forward-only recovery and stale-backup quarantine; CRM-A73–A77 |

### 12.3 Design consistency cross-check

- **ERD ↔ API:** every mutation route maps to a named entity/relationship; Contact-parent Activities map to activities.contact_id and current client_contacts relationship validation.
- **Permission matrix ↔ endpoints:** lead.convert is a workspace permission, not a client scope; owner grant/revoke routes administer it; conversion checks it and lead visibility inside the transaction.
- **Grant model ↔ database:** client grants are one row per client/scope; batch request produces N rows atomically and returns grants[]; workspace permission grants are a separate entity with a separate allowlist and indexes.
- **Recovery ↔ backup/restore:** SQLite is not the authority for monotonic security generation; any restored generation below the external anchor is quarantined; session/recovery validity is generation-bound.
- **Roadmap ↔ scope:** CRM remains first; Services & Offers, Projects & Tasks, Shared Brain, Agent Orchestration, then Marketing Integrations remain later distinct milestones. None is started by this document.
- **Test specification ↔ evidence:** CRM-A01–A80 are future acceptance requirements; none is represented as executed by this documentation task.

## 13. Delivery and review gates

### Gate A — Design review (current)

Deliver ERD, lifecycle rules, duplicate policy, API contracts, authorization matrix, migration/recovery design, and acceptance-test specifications to ITRB. No code or DB changes.

### Gate B — Owner implementation authorization

After ITRB approves the design, present a scoped implementation plan with allowlisted files, migration sequence, authentication dependency decision, test plan, backup/restore plan, and rollback criteria. Wait for explicit Agency Owner approval.

### Gate C — CRM implementation

Implement only CRM Foundation. No Services & Offers, Projects & Tasks, Shared Brain, orchestration, agent runtime, or integrations.

### Gate D — Verification and ITRB review

Run tests, security checks, migration compatibility, backup/restore drills, and platform-specific CI. Submit raw evidence to ITRB. No production readiness claim without separate evidence.

## 14. Open decisions and risks

| ID | Decision / risk | Safe default pending decision |
|---|---|---|
| CRM-DEC-01 | Authentication mechanism and password/session implementation | CRM blocked until reviewed authentication exists; no anonymous CRM access |
| CRM-DEC-02 | Operator scope and delegation granularity | No implicit workspace-wide operator rights |
| CRM-DEC-03 | Whether Sales can finalize a Won opportunity | Owner-only finalization |
| CRM-DEC-04 | Required lead qualification fields | Require source, owner, and qualification outcome; allow explicit unknowns |
| CRM-DEC-05 | Duplicate match thresholds and manual resolution UI | Exact-match constraints plus candidate warnings; never auto-merge |
| CRM-DEC-06 | Data retention, export, deletion, and lawful basis | No automatic CRM/audit deletion until approved policy exists |
| CRM-DEC-07 | Backup storage location and numerical RPO/RTO | Require external backup copy and restore drill; numerical targets remain unset |
| CRM-DEC-08 | Migration inventory and next sequence number | Re-enumerate migration directory immediately before implementation |
| CRM-DEC-09 | Conflicting roadmap grouping/order across prior documents | The explicit ITRB-approved sequence in Section 1 is controlling; older phase groupings do not reorder or combine milestones. Reconcile source documents in a separate documentation task. |
| CRM-DEC-10 | Exact authentication/session implementation and password-hash dependency | No CRM access until a separate authentication ADR and tested implementation exist. |
| CRM-DEC-11 | Hardware-backed monotonic security anchor adapter and key custody | Require TPM-backed monotonic state where supported; otherwise separately protected signed checkpoint outside SQLite rollback domain; fail closed until verified. |
| CRM-DEC-12 | Reverse proxy deployment topology and trusted proxy CIDRs | Direct TLS preferred; if proxy termination is used, explicit peer allowlist and header sanitization are mandatory. |
| CRM-DEC-13 | Numerical RPO/RTO and backup retention | Owner decision required before production readiness; no numerical targets assumed. |
| CRM-RISK-01 | Existing application has no demonstrated authenticated principal | High; blocks CRM endpoints until resolved |
| CRM-RISK-02 | Current sql.js whole-file export persistence may become costly as data grows | Measure database size/write latency before production |
| CRM-RISK-03 | Windows synchronization and backup/restore work remains open | Do not claim validated until raw evidence is supplied |

## 15. Explicit non-goals

This milestone does not implement or authorize:

- Services & Offers catalog or proposal/contract management;
- Projects, tasks, deliverables, or campaign management;
- Shared Brain, knowledge base, or shared memory;
- Agent Runtime, Agent Orchestration, agent-to-agent messaging, or autonomous execution;
- WhatsApp, email, social, advertising, analytics, billing, or other external integrations;
- production deployment, destructive data cleanup, or changes to user-local Windows data;
- any change to `.local-preserve/councils.ts`.

## 16. ITRB review request

Please independently review:

1. Domain model and ERD correctness, especially lead conversion and contact cardinality.
2. Duplicate policy and idempotency behavior under concurrency.
3. Authentication prerequisite and server-side client-data isolation.
4. Authorization matrix and least-privilege defaults.
5. API contract completeness and state-transition semantics.
6. SQLite migration compatibility and append-only audit strategy.
7. Backup, restore, RPO/RTO decision gates.
8. Acceptance-test coverage and evidence requirements.
9. Compliance with the approved roadmap and explicit scope exclusions.
10. Persisted client grant lifecycle, revocation immediacy, and audit evidence.
11. First-owner bootstrap and offline recovery threat model.
12. Definitive actor/assignee and Idempotency-Key API semantics.
13. Exactly-one-parent Activity invariant and API contract.
14. Grant indexes, membership-suspension behavior, and owner bootstrap/recovery acceptance tests.
15. Exact conversion permission identifier, grantor authority, lead visibility, and revoke behavior.
16. Mandatory HTTPS, loopback exception, cookie attributes, and trusted reverse-proxy boundary.
17. All mutation endpoint schemas and response/error/audit contracts.
18. Contact temporal indexes, half-open interval overlap controls, and concurrent update semantics.
19. Multi-scope grant cardinality, atomicity, response shape, and revoke behavior.
20. Monotonic security anchor, stale-backup quarantine, and recovery-forward protocol.

**Requested decision:** APPROVE / APPROVE WITH CONDITIONS / CHANGES REQUESTED.

**V0.3.0 submission boundary:** the finding matrix is the author's document-level self-assessment only. The independent ITRB retains exclusive authority to accept, partially accept, or reject any finding. CI success, if any, is not evidence that proposed controls are implemented or operational.

**Reminder:** This document is a design proposal only. It does not authorize implementation, migration, production operation, or any claim that the CRM exists.
