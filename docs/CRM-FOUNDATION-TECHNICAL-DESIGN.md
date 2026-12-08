# CRM Foundation — Technical Design

**Document ID:** MAJLIS-CRM-TD-001  
**Version:** 0.2.0  
**Status:** DRAFT — revised after ITRB CHANGES_REQUESTED review  
**Baseline:** `main` at the time of inspection; Agency Operating Model V1.0  
**Scope authorization:** Planning and architectural design only  
**Implementation authorization:** NOT GRANTED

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

1. Authenticate the actor and resolve workspace/client scope.
2. Load and lock the lead within the authorized workspace.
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
| `auth_sessions` | `id`, `user_id`, `token_hash`, `created_at`, `expires_at`, `last_seen_at`, `revoked_at`, `rotated_from_session_id` | Store only a cryptographic hash of an opaque random token; index active sessions by user; revocation checked server-side. |
| `owner_bootstrap_state` | `id`, `workspace_id`, `completed_at`, `completed_by_user_id`, `recovery_secret_hash`, `recovery_secret_used_at`, `recovery_secret_expires_at` | Singleton per installation/workspace; no reusable bootstrap credential; recovery secret stored hashed and single-use; state transition is transactional and irreversible through public API. |
| `clients` | `id`, `workspace_id`, `name`, `normalized_name`, `website_host`, `status`, `created_by`, timestamps | Unique workspace/id; indexes on normalized name and website host; soft archive. |
| `contacts` | `id`, `workspace_id`, `first_name`, `last_name`, `email`, `normalized_email`, `phone`, `normalized_phone`, timestamps | Unique workspace/normalized_email where non-null; no cross-workspace references. |
| `client_contacts` | `workspace_id`, `client_id`, `contact_id`, `relationship_title`, `is_primary`, `is_billing_contact`, `valid_from`, `valid_to` | Composite FK to client and contact; unique active client/contact relationship; at most one active primary contact per client. |
| `leads` | `id`, `workspace_id`, `company_name`, `normalized_company_name`, `source`, `status`, `owner_user_id`, `need_summary`, `next_follow_up_at`, conversion fields, timestamps | Status CHECK; workspace-scoped indexes; converted client FK nullable until conversion. |
| `lead_contacts` | `workspace_id`, `lead_id`, `contact_id`, `relationship_type`, `is_primary` | Composite FKs; a contact can be linked to a lead and later a client. |
| `opportunities` | `id`, `workspace_id`, `lead_id`, `client_id`, `name`, `stage_key`, `amount_minor`, `currency`, `expected_close_date`, `owner_user_id`, `closed_reason`, timestamps | Exactly one of lead_id/client_id may be set according to lifecycle; stage and amount validated. |
| `opportunity_stage_history` | `id`, `workspace_id`, `opportunity_id`, `from_stage`, `to_stage`, `actor_user_id`, `reason`, `occurred_at` | Append-only; no UPDATE/DELETE in application repositories. |
| `activities` | `id`, `workspace_id`, `lead_id`, `client_id`, `opportunity_id`, `type`, `summary`, `due_at`, `completed_at`, `completed_by_user_id`, `created_by` | **Exactly one** of `lead_id`, `client_id`, `opportunity_id` is non-NULL, enforced by a SQL `CHECK` sum equal to 1; each nullable parent uses a composite FK with workspace; parent is immutable after creation in v1; visibility follows parent authorization. |
| `audit_events` | `id`, `workspace_id`, `actor_user_id`, `actor_type`, `action`, `entity_type`, `entity_id`, `before_json`, `after_json`, `reason`, `correlation_id`, `occurred_at` | Append-only; redact credentials and unnecessary personal data; indexed by entity/time and actor/time. |
| `idempotency_records` | `workspace_id`, `actor_user_id`, `operation`, `key`, `request_hash`, `response_json`, `created_at`, `expires_at` | Unique workspace/actor/operation/key. |
| `outbox_events` | `id`, `workspace_id`, `event_type`, `aggregate_type`, `aggregate_id`, `payload_json`, `created_at`, `published_at` | Persisted in same transaction as domain change; delivery/retry is later implementation detail. |

All client-owned tables include `workspace_id`. Repository queries must constrain workspace and authorized client scope. Composite foreign keys should include `workspace_id` to prevent cross-workspace references even if application code is defective.

`client_access_grants` is the authoritative persisted source for client-level authorization. `allowedClientIds` is a derived, request-scoped result—not a stored or caller-supplied authority. Every grant row is evaluated for matching workspace, subject user, client, scope, `status='active'`, `starts_at <= now` (or NULL), and `expires_at > now` (or NULL). Revoked/expired rows never authorize. No positive authorization cache may outlive a request; if a later implementation introduces caching, grant mutations must increment a workspace/user authorization version and invalidate all affected sessions/caches before the mutation is considered committed. Cross-workspace grants are rejected by composite foreign keys.

### 6.2 Relationship cardinality

- Workspace 1:N users through memberships; user N:M workspaces in the schema, even though first deployment uses one.
- Workspace 1:N clients, leads, contacts, opportunities, and audit events.
- Client N:M contacts through `client_contacts`.
- Lead N:M contacts through `lead_contacts`.
- Lead 1:N opportunities before conversion; after conversion, opportunities may be re-parented to the resulting client only through an audited conversion transaction.
- Opportunity 1:N immutable stage history.
- Activity belongs to exactly one primary CRM aggregate (lead, client, or opportunity).

## 7. Authentication and server-side authorization

### 7.1 Authentication prerequisite

The inspected API currently has no demonstrated authenticated principal. CRM implementation is blocked until an authentication design is separately reviewed and implemented.

Recommended baseline for this self-hosted, single-agency installation:

- Explicit first-run owner bootstrap through a **local, offline administrative CLI only**; no public setup endpoint and no public self-registration.
- The bootstrap command is permitted only when no active `agency_owner` membership exists and bootstrap state is incomplete. It must acquire the existing database process lock, verify the target workspace, prompt interactively for the owner email and password (no password in command-line arguments/environment/logs), create the user plus `agency_owner` membership and mark bootstrap complete in one transaction. Concurrent invocations must result in exactly one successful owner creation; all later invocations fail closed. No default password or shared bootstrap token exists.
- At setup, generate a high-entropy, one-time recovery secret and display it once to the local operator; persist only its cryptographic hash, expiry, and used state. The owner must store it offline. Never log or return it from an HTTP endpoint.
- Owner recovery is also local/offline CLI-only and requires OS-level access to the installation host, exclusive process lock, a verified pre-recovery backup, a valid unexpired unused recovery secret, and explicit interactive confirmation. In one transaction it rotates the owner's credential, revokes all active sessions, consumes the recovery secret, and appends a security audit event. A new recovery secret is generated and shown once. If the secret is lost or expired, recovery requires a separately documented break-glass procedure with physical/administrative host access and backup verification; there is no remote bypass or automatic owner recreation.
- The bootstrap/recovery command must refuse to run while the application is concurrently writing or when the DB integrity check fails. The exact CLI packaging and cryptographic library remain implementation decisions subject to security review.
- Passwords stored only as a modern salted password hash (Argon2id preferred; final library choice requires dependency/security review).
- Opaque random session tokens; only token hashes stored server-side.
- HttpOnly, Secure (when HTTPS), SameSite cookie; CSRF protection for cookie-authenticated state-changing requests.
- Session expiry, rotation after login/privilege changes, logout/revocation, rate limiting, and audit of authentication events. Session tokens are opaque, high-entropy, cookie-only, and stored as hashes; rotate on authentication and privilege changes; revoke on logout, password reset, grant revocation affecting access, or membership suspension.
- No identity inferred from the current hard-coded “Workspace owner” UI label.
- OIDC/SSO is a future option, not a prerequisite assumed to exist.

The exact authentication implementation and deployment HTTPS model remain ITRB decision items. Until authentication is implemented and tested, CRM endpoints must fail closed.

### 7.2 Authorization model

Use RBAC plus explicit client grants (scoped RBAC). A workspace membership establishes the user's workspace role; it does **not** confer access to every client unless the role's explicitly documented workspace-wide permission applies. For scoped roles, access is granted only by `client_access_grants`. Roles:

- `agency_owner`: all CRM records in the workspace; manage memberships and policy.
- `agency_operator`: workspace-wide operational access only when explicitly granted.
- `sales`: leads, contacts, and opportunities; client read access needed for assigned opportunities.
- `client_approver`: read/update only explicitly granted client records and authorized contacts; no workspace-wide lead visibility.
- `client_contributor`: read limited client records and create permitted notes/activities; no commercial-stage or membership changes.

Grant scope keys are a closed allowlist: `client.read`, `client.update_profile`, `contact.read`, `contact.link`, `activity.read`, `activity.create`, `activity.update_own`, `opportunity.read`, and `opportunity.propose_transition`. The first release does not support wildcard scopes. `client_access_grants` cannot grant workspace membership, role administration, lead visibility, owner authority, or final commercial approval.

Grant lifecycle and administration:

1. Only `agency_owner` may create, change, or revoke grants in v1. A delegated operator cannot grant onward access.
2. A grant is created by `POST /clients/{clientId}/access-grants`; the server derives `workspace_id` and `granted_by_user_id`, validates the target user has an active membership in the same workspace, validates the client is in that workspace, and accepts only allowlisted scopes and optional UTC expiry.
3. Grant creation requires a reason and is committed with an immutable `client_access.granted` audit event in the same transaction.
4. Revocation is `DELETE /clients/{clientId}/access-grants/{grantId}` (soft revoke). The server records `revoked_by_user_id`, `revoked_at`, and reason; it never deletes the grant row. Revoke is idempotent; a repeated revoke returns the existing revoked state.
5. Expiry is enforced at authorization time even if no background job has updated the row to `expired`. A maintenance task may mark expired rows for reporting only; it is not part of authorization correctness.
6. Grant changes take effect on the next request. Authorization is resolved from current persisted state; no stale session claim or UI state can preserve revoked access.
7. Self-grants are rejected for every role, including the owner; owner workspace authority does not require a client grant.

Every request resolves a trusted principal from the server session, then a trusted workspace membership, then current active `client_access_grants`. `allowedClientIds` is calculated server-side for the requested operation and required scope; it is never accepted from a request, token payload, UI, or client cache. Client IDs in URL/body are selectors only; the server intersects them with current grants. Missing identity, membership, grant, scope, or valid grant period yields deny.

### 7.3 Authorization matrix

Legend: **A** = all workspace records; **S** = assigned/scoped records only; **G** = explicitly granted client records; **—** = denied; **M** = membership administration.

| Resource/action | Owner | Operator | Sales | Client approver | Client contributor |
|---|---:|---:|---:|---:|---:|
| List all leads | A | S/A only if delegated | S | — | — |
| Create/update lead | A | S/A only if delegated | S | — | — |
| Convert lead | A | S only with conversion grant | S only with conversion grant | — | — |
| List clients | A | S/A only if delegated | S | G | G |
| Update client profile | A | S/A only if delegated | S limited fields | G limited fields | — |
| Read contacts | A | S/A only if delegated | S | G | G |
| Create/update contact links | A | S/A only if delegated | S | G limited | — |
| Create/update opportunity | A | S/A only if delegated | S | — | — |
| Change opportunity stage | A | S/A only if delegated | S except owner-only terminal approval | — | — |
| Read audit events | A | S only if delegated | own actions/scoped | own client-visible events only | — |
| Manage workspace users/roles | M | — | — | — | — |
| Create/revoke client access grants | Owner only | — | — | — | — |
| Run first-owner bootstrap/recovery | Local host operator only, offline CLI; not an API permission | — | — | — | — |

The exact operator delegation model and whether sales may mark a deal won are **DECISION REQUIRED**. Safe default: only agency owner may finalize `won`; sales may request the transition.

### 7.4 Enforcement requirements

- Authentication middleware runs before every `/api/v1/crm/*` handler.
- Authorization service returns a typed context: `actorId`, `workspaceId`, `role`, `allowedClientIds`, `permissions`, and `authorizationVersion`. The context is derived from the authenticated session, active membership, and current persisted grants.
- Repository methods require this context; do not expose unscoped `getById(id)` for client-owned entities.
- Every SELECT/UPDATE/DELETE includes workspace and client scope predicates.
- Every write validates both parent and child records in the same authorized workspace.
- No authorization decision is made in React alone.
- A guessed ID from another workspace/client returns 404 (not 403) to reduce record enumeration.
- Permission failures are audit-logged without leaking record contents.
- Grant creation/revocation and membership suspension invalidate any derived authorization context; the next request must re-read current grant state. A grant revocation cannot be delayed until session expiry.
- Only the owner can grant/revoke in v1; a failed or missing grant lookup is deny-by-default.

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
| POST | `/leads/{leadId}/convert` | Atomic lead-to-client conversion |
| GET | `/clients` | List only authorized clients |
| POST | `/clients` | Create client manually with duplicate check |
| GET | `/clients/{clientId}` | Read authorized client and contact relationships |
| PATCH | `/clients/{clientId}` | Update allowlisted client fields |
| GET | `/contacts` | Search contacts in authorized scope |
| POST | `/contacts` | Create contact |
| PATCH | `/contacts/{contactId}` | Update contact |
| POST | `/clients/{clientId}/contacts` | Link an existing/new contact to a client |
| GET | `/clients/{clientId}/access-grants` | Owner lists grants for this client |
| POST | `/clients/{clientId}/access-grants` | Owner creates a scoped grant |
| DELETE | `/clients/{clientId}/access-grants/{grantId}` | Owner revokes a grant; soft revoke only |
| DELETE | `/clients/{clientId}/contacts/{contactId}` | End relationship (soft close, not delete contact) |
| GET | `/opportunities` | List scoped opportunities |
| POST | `/opportunities` | Create opportunity for qualified lead or client |
| GET | `/opportunities/{opportunityId}` | Read opportunity and stage history |
| PATCH | `/opportunities/{opportunityId}` | Update non-stage fields |
| POST | `/opportunities/{opportunityId}/transitions` | Change stage with reason and preconditions |
| GET | `/activities` | List activities only within authorized parent scope |
| POST | `/activities` | Create activity against exactly one lead, client, or opportunity |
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

### 8.6 Client grant API contract

`POST /clients/{clientId}/access-grants` request (closed object): `userId` required UUID of an active workspace member; `scopes` required non-empty unique array of the scope keys listed in Section 7.2; `expiresAt` optional nullable UTC ISO 8601 timestamp in the future; `reason` required string 1–1,000. `workspaceId`, `grantedByUserId`, `status`, and timestamps are server-derived and rejected if supplied. Response returns grant ID, subject user, client ID, scopes, status, expiry, and audit event ID. Only `agency_owner` may call this endpoint.

`DELETE /clients/{clientId}/access-grants/{grantId}` request: closed object containing `reason` required string 1–1,000. Response returns the persisted revoked grant state and audit event ID. A grant belonging to another client/workspace returns 404. Repeating a revoke is idempotent and does not create duplicate audit events.

### 8.7 Activity API contract and parent integrity

`POST /activities` accepts a closed object with exactly one `parent` discriminator: `{ "type": "lead", "id": "..." }`, `{ "type": "client", "id": "..." }`, or `{ "type": "opportunity", "id": "..." }`; exactly one is allowed. It also requires `type` from (`note`, `call`, `meeting`, `email_record`, `follow_up`), `summary` string 1–4,000, and optional nullable UTC `dueAt`. The server derives workspace, creator, and parent foreign-key column. The parent must exist in the same workspace and be authorized for `activity.create` before insert.

Database invariant: `CHECK ((lead_id IS NOT NULL) + (client_id IS NOT NULL) + (opportunity_id IS NOT NULL) = 1)`, with composite `(workspace_id, parent_id)` foreign keys for each nullable parent. This enforces exactly one parent even if application validation is bypassed. The parent reference is immutable in v1; moving an activity requires creating a new activity and separately auditing/archive-marking the old one. `PATCH /activities/{activityId}` may change only `type`, `summary`, and `dueAt`; completion uses the dedicated endpoint and records `completed_at` and `completed_by_user_id`. Reads and writes always re-authorize the sole parent at request time.

### 8.8 Common write semantics

Every mutating route uses the common idempotency contract in Section 8.1. `ownerUserId` and `workspaceId` are not accepted on any public CRM payload. Actor IDs are always server-derived. Assignment targets, grant subjects, and parent IDs are references, not proof of permission; each is validated against active workspace membership and required grant/role in the same transaction as the write.

## 9. Audit, integrity, and privacy

Audit events are append-only through the application layer. Record at minimum:

- authentication success/failure, session revoke, membership/role changes, first-owner bootstrap and owner recovery;
- client access grant create/revoke/expiry and denied grant checks;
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
- Use explicit transactions for conversion, stage transitions, and multi-row relationship changes.
- Use indexes for every workspace/client-scoped list and foreign-key lookup.
- Keep write transactions short; do not perform network calls inside them.
- Enforce single-writer process ownership using the existing process lock or a reviewed replacement.
- Document that sql.js is an in-memory SQLite engine persisted by whole-file export; do not claim WAL behavior unless the storage engine is changed and tested.
- Evaluate database growth and full-export cost before high-volume production use.

## 11. Backup, restore, and recovery requirements

These requirements are design gates, not evidence that backup/restore is already operational.

1. Backup must capture a consistent database snapshot while the application owns the process lock.
2. Backup output must be written to a temporary file, fsynced, atomically renamed, and accompanied by a manifest containing timestamp, application commit, schema version, byte size, and SHA-256.
3. Backup retention must be configurable and documented; at least one copy must be stored outside the primary data directory.
4. Backup integrity must be verified by reopening the copy and running SQLite integrity and foreign-key checks.
5. Restore must be rehearsed against an isolated copy, never first tested against the only live database.
6. A restore drill must record source backup hash, restored database hash, migration state, integrity results, and sample record counts.
7. Define target RPO/RTO with the owner before production readiness. No numerical RPO/RTO is invented in this design.
8. Recovery must preserve audit history and idempotency safety; replaying a conversion request after restore must not create a second client.
9. Windows-specific backup, file-lock, rename, and synchronization behavior remains unverified and is a separate open evidence item.

## 12. Acceptance-test specification for ITRB

These are required tests for a later implementation; none is claimed as run. The original 28 scenarios are retained; CRM-A29–CRM-A46 add the ITRB grant, bootstrap/recovery, API, and Activity coverage.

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
| CRM-A38 | Idempotency key reused with changed body or different route | 409; no second mutation |
| CRM-A39 | Concurrent same-key writes | One mutation commits; other receives original response or deterministic in-progress result |
| CRM-A40 | Create Activity with no parent or two parent references | Rejected by API and database CHECK; no row created |
| CRM-A41 | Activity references a parent in another workspace | Composite FK/repository authorization rejects insert |
| CRM-A42 | Activity parent is changed through PATCH | 400/422; parent remains unchanged |
| CRM-A43 | Activity read after parent grant revoked | 404/403 according to non-enumeration policy; no activity data disclosed |
| CRM-A44 | Bootstrap CLI receives password in argv/env or is run remotely | CLI rejects unsafe invocation; no secret is logged or persisted in plaintext |
| CRM-A45 | Recovery CLI runs without exclusive lock or verified backup | Recovery aborts before credential/session mutation |
| CRM-A46 | Owner recovery succeeds then old recovery secret is reused | Second recovery is denied; no credential/session changes |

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

**Requested decision:** APPROVE / APPROVE WITH CONDITIONS / CHANGES REQUESTED.

**Reminder:** This document is a design proposal only. It does not authorize implementation, migration, production operation, or any claim that the CRM exists.
