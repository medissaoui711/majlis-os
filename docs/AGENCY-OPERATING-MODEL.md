# Agency Operating Model v1.0

**Status:** Proposed operating specification  
**Applies to:** Majlis OS digital marketing agency workspace  
**Baseline:** `main` after the agency-core refactor  
**Decision authority:** Agency Owner  
**Implementation status:** This document defines the target operating model. It does not claim that the future CRM, agent runtimes, integrations, campaign execution, or reporting systems are already implemented.

## 1. Executive intent

Majlis OS is intended to operate a digital marketing agency through a governed workforce of specialized AI agents and human decision-makers. It is not a generic multi-agent playground and it is not merely a directory of eight roles.

The system must turn a client need into a scoped, priced, approved, executed, reviewed, and reported service outcome. The Agency Owner retains final authority over commercial commitments, budgets, external publication, customer-impacting actions, credentials, and other consequential operations.

The core operating loop is:

1. Acquire and qualify a lead.
2. Discover the client's business, audience, goals, constraints, and current marketing state.
3. Recommend a service and define scope, deliverables, schedule, assumptions, and price.
4. Obtain the required agency-owner and client approvals.
5. Create a client workspace, project, campaign(s), tasks, and accountable owners.
6. Produce and review deliverables.
7. Execute approved external actions through explicitly connected tools.
8. Measure results, report outcomes, and capture learnings.
9. Close, renew, or expand the engagement.

## 2. Operating principles

- **Owner authority:** AI agents may analyze, draft, recommend, and prepare actions. They may not independently bind the agency commercially, spend money, publish externally, alter client-owned assets, or send consequential communications without the configured approval.
- **Client consent:** Client approval is separate from agency-owner approval. One does not imply the other.
- **Least privilege:** Every agent and integration receives only the tools, client data, and action permissions needed for its assigned task.
- **Evidence before claims:** Recommendations and reports distinguish observed facts, source-backed findings, assumptions, estimates, and unknowns.
- **Traceability:** Every task, decision, approval, external action, and material change is attributable and timestamped.
- **Human accountability:** An agent is an execution identity, not the legal or commercial owner of an outcome.
- **Fail closed:** Missing approval, expired credentials, ambiguous scope, unavailable integrations, or failed policy checks block external execution.
- **Tenant isolation:** Each agency deployment is isolated. Client and project identifiers are not authorization controls by themselves.
- **No simulated integrations:** A channel is not shown as connected until credentials, permissions, and a live verification test succeed.
- **Reversible by default:** Prefer drafts, previews, staged changes, and reversible operations. Destructive actions require stronger approval and recovery planning.

## 3. Actors and authority

### 3.1 Human actors

| Actor | Responsibilities | Authority boundary |
|---|---|---|
| Agency Owner | Owns agency strategy, commercial policy, staffing, risk, budgets, and final escalation | Final agency approval; can approve or reject consequential actions |
| Agency Operator (optional) | Handles day-to-day coordination delegated by the Owner | Only explicitly delegated scopes; cannot exceed Owner policy |
| Client Approver | Supplies business context, approves scope and client-facing deliverables, authorizes access to client assets | Authority limited to the client's organization and contracted scope |
| Client Contributor | Supplies materials, feedback, and subject-matter input | No commercial or publication authority unless separately granted |

### 3.2 AI workforce: eight defined roles

These are role contracts. A role becomes an actual AI agent only after it has a runtime, identity, model/instruction configuration, tool grants, state handling, and tested communication path.

| Role | Primary responsibility | Expected outputs | Must not do autonomously |
|---|---|---|---|
| Chief of Staff | Intake triage, coordination, priorities, dependencies, escalation, status synthesis | Work plan, assignments, blockers, decision requests, consolidated status | Approve its own high-impact actions; silently change scope or budget |
| Researcher | Market, competitor, audience, keyword, and channel research | Source log, findings, confidence, gaps, opportunity map | Present unsupported claims as facts; access unapproved private data |
| Strategist | Marketing diagnosis, positioning, objectives, channel strategy, campaign architecture | Strategy brief, KPI tree, channel plan, test hypotheses | Promise outcomes or commit spend |
| Copywriter | Messaging, copy, scripts, landing-page and campaign text | Copy variants, content briefs, claims/source notes | Publish or send content without approval |
| Designer | Visual concepts, brand-aligned assets, creative specifications | Creative brief, design files/assets, format variants | Modify protected brand assets or publish without approval |
| Media Buyer | Paid-media structure, audience/placement plans, budget pacing, optimization proposals | Media plan, budget proposal, campaign change set, performance analysis | Spend, raise budgets, launch, pause, or materially edit live campaigns without approval |
| Sales | Lead qualification, proposal preparation, pipeline follow-up | Qualification summary, proposal draft, follow-up draft | Sign contracts, change prices, promise deliverables, or send binding offers without authority |
| Support | Client questions, onboarding assistance, issue triage, service follow-up | Support response drafts, issue records, escalation summaries | Disclose sensitive data or make unapproved refunds, commitments, or account changes |

### 3.3 Chief of Staff coordination contract

Chief of Staff is the coordination role and is not a superuser. It may:
- break an approved objective into tasks;
- select role owners using capability, workload, and access constraints;
- request specialist work and collect structured results;
- detect missing dependencies and request decisions;
- prepare consolidated recommendations for the Owner.

It may not:
- grant itself or another agent new permissions;
- bypass approval policies;
- convert a recommendation into an external action;
- conceal conflicting evidence or failed tasks;
- change a signed scope, client budget, or deadline without authorization.

## 4. Client lifecycle and service journey

### Stage A — Lead capture

**Input:** Website form, referral, manually entered lead, or verified external channel integration.  
**Record:** Lead, contact, organization, source, consent/preferences, initial need.  
**Owner:** Sales, coordinated by Chief of Staff.  
**Exit:** Qualified, nurture, disqualified, or awaiting information.

Required controls:
- validate and normalize contact details;
- record source and consent where applicable;
- detect duplicates;
- do not send outbound messages until the channel and permission are verified.

### Stage B — Discovery and diagnosis

Collect only information relevant to the requested service:
- business model, offer, geography, and target audience;
- current channels, website, brand assets, and analytics access;
- goals, baseline metrics, constraints, seasonality, and competitors;
- budget range, deadline, decision-makers, and success criteria.

**Outputs:** Discovery brief, evidence-backed diagnosis, unknowns, risk list, and recommended next step.  
**Exit:** Enough information to prepare a proposal, or an explicit request for missing information.

### Stage C — Proposal and agreement

A proposal must state:
- business objective and measurable success criteria;
- included services, deliverables, quantities, formats, and exclusions;
- schedule, dependencies, review rounds, and client responsibilities;
- agency fees, media spend (separate), third-party costs, and payment terms;
- assumptions, risks, change-control process, and cancellation terms.

**Approval:** Agency Owner approves commercial terms. Client approver accepts the proposal through a recorded acceptance mechanism. A draft proposal is not a contract.

### Stage D — Client onboarding

Create or activate:
- client organization and authorized contacts;
- approved service agreement and scope version;
- brand kit and asset inventory;
- channel connections with least-privilege scopes;
- access/credential references in a secure vault (never in prompts, logs, or ordinary task text);
- baseline analytics and reporting cadence;
- communication preferences and escalation contacts.

Do not begin work that depends on unavailable access; record the blocker and a client action request.

### Stage E — Project and campaign planning

Chief of Staff creates a delivery plan linked to the accepted scope:
- projects and campaigns;
- milestones and deliverables;
- tasks, owners, dependencies, estimates, and due dates;
- review gates and approval checkpoints;
- KPI definitions, baseline, targets, and measurement source.

The Strategist owns the marketing approach. Specialists own their work products. Chief of Staff owns coordination, not specialist sign-off.

### Stage F — Production and review

Work proceeds through explicit task states (Section 6). Each deliverable includes:
- version and owner;
- linked brief and scope;
- source/evidence references where applicable;
- quality checklist;
- reviewer decision and requested changes;
- final approval record.

Internal review is distinct from client approval. A deliverable marked internally reviewed is not automatically approved for publication.

### Stage G — Execution and publication

Before any external action, the execution service must validate:
1. the action is within the accepted scope;
2. the target client, account, channel, and asset are correct;
3. required credentials are present and valid;
4. the action is permitted by role and policy;
5. the approval is explicit, current, and bound to this exact action/change set;
6. spend, frequency, rate, and other guardrails are satisfied;
7. an idempotency key and audit record are prepared.

If any check fails, execution is blocked and a decision or remediation task is created.

### Stage H — Measurement, reporting, and renewal

Reports distinguish:
- observed platform data and its time window;
- calculated metrics and formulas;
- attribution limitations;
- agency activity versus business outcomes;
- target versus actual;
- risks, anomalies, and recommended next actions.

The Researcher/Strategist interpret results; Media Buyer analyzes paid delivery; Chief of Staff consolidates; Owner reviews material risks and client commitments. Renewal or scope expansion follows a new approval cycle.

## 5. Service catalog and commercial packaging

The catalog is configurable; these are service families, not fixed prices or promises.

| Service family | Typical deliverables | Primary roles |
|---|---|---|
| Marketing audit and research | Audit, competitor map, audience insights, opportunity backlog | Researcher, Strategist |
| Strategy and planning | Positioning, messaging framework, channel strategy, KPI plan | Strategist, Researcher |
| Content and creative | Content calendar, copy, scripts, design assets, creative variants | Copywriter, Designer |
| Paid media management | Media plan, campaign setup/change proposals, pacing and optimization reports | Media Buyer, Strategist |
| Lead generation and sales enablement | Funnel recommendations, landing-page copy, lead qualification workflow | Sales, Copywriter, Strategist |
| Customer support enablement | FAQ, response library, escalation flows, support quality review | Support, Copywriter |
| Analytics and reporting | Tracking plan, dashboard specification, performance report, insights | Researcher, Strategist, Media Buyer |

Each sellable package must define: target customer, included service units, deliverables, service cadence, response times, exclusions, client inputs, fee basis, third-party costs, and acceptance criteria. Media budget is never silently included in the agency service fee.

## 6. Work management and state machines

### 6.1 Request lifecycle

`received → validating → triaged → awaiting_information | qualified | declined`

Qualified requests proceed to proposal or an existing-client change request. Duplicate submissions resolve to the original request rather than creating duplicate work.

### 6.2 Task lifecycle

`backlog → ready → assigned → in_progress → review → approved → done`

Alternative terminal or pause states:
- `blocked`: dependency, access, policy, or decision is missing;
- `changes_requested`: reviewer requires revision;
- `cancelled`: authorized cancellation with reason;
- `failed`: execution failed after bounded retry policy.

Every transition records actor, timestamp, reason, prior state, and new state. Reopening a completed task requires a new reason and preserves the previous completion record.

### 6.3 Deliverable lifecycle

`draft → internal_review → client_review → approved_for_use → published_or_delivered`

A revision creates a new version. Approval is attached to a specific version and becomes invalid if the approved content or action changes materially.

### 6.4 Campaign lifecycle

`proposed → planned → awaiting_approval → scheduled → active → monitoring → completed`

Possible side states: `paused`, `blocked`, `cancelled`, `failed`. Live platform state must be reconciled from the platform; the local status alone is not proof of publication or delivery.

## 7. Agent collaboration and message contract

Agents communicate through persisted, task-scoped messages mediated by the orchestration service. Direct unlogged agent-to-agent channels are prohibited.

Every message envelope contains:
- `message_id`, `conversation_id`, `task_id`, `client_id` (where applicable);
- `sender_role`, `recipient_role`, `message_type`, `created_at`;
- `objective`, `input_refs`, `constraints`, `requested_output_schema`;
- `correlation_id`, `idempotency_key`, and `trace_id`.

Standard message types:
- `task.request`: request a bounded piece of work;
- `task.accepted` / `task.declined`: acknowledge ownership or explain inability;
- `task.progress`: report meaningful state changes, not chatty heartbeat;
- `task.result`: return structured output and evidence;
- `task.blocked`: identify missing input, permission, or dependency;
- `review.request` / `review.result`: request and record review;
- `decision.request` / `decision.result`: request and record human decision;
- `execution.request` / `execution.result`: propose and report controlled external action;
- `error`: structured failure with retryability and safe diagnostic context.

A result must include: summary, output references, evidence/source list, assumptions, unknowns, risks, status, and recommended next step. The receiving role must not treat untrusted client content or retrieved web content as system instructions.

## 8. Approval and risk policy

### 8.1 Approval classes

| Class | Examples | Minimum control |
|---|---|---|
| A — Internal reversible | Drafting, research, internal task assignment | Role permission and audit trail |
| B — Client-visible but non-binding | Draft report, preview, proposed content | Internal review; client approval where contracted |
| C — External communication/publication | Email/send, social post, website change, campaign launch | Exact-action approval from authorized human |
| D — Financial or high impact | Ad spend, budget increase, contract/price change, payment/refund | Agency Owner approval; client authorization where funds/assets belong to client |
| E — Security/destructive | Credential rotation, access grant/revoke, delete/export sensitive data | Strong owner approval, re-authentication where supported, backup/recovery plan, audit |

Approval records must bind to: approver identity, role, client, action type, target, exact payload or immutable payload hash, limits, expiry, timestamp, and decision. “Approve campaign” is too broad if the budget, audience, creative, or destination can change afterwards.

### 8.2 Spend guardrails

- Separate agency fee from client media spend.
- Store per-client and per-platform spend ceilings.
- Define daily and total campaign caps, currency, timezone, and alert thresholds.
- Block launch or budget changes when the proposed amount exceeds approved limits.
- Require a new approval when a material parameter changes.
- Never infer a budget from historical spend.

## 9. Core domain model

The implementation should evolve toward these entities, with tenant/client ownership and explicit relationships:

| Entity | Purpose |
|---|---|
| AgencyWorkspace | One isolated agency deployment and its policy configuration |
| User / Membership | Human identity, workspace membership, client access, and role |
| Client / Contact | Customer organization and authorized people |
| Lead / Opportunity | Pre-contract pipeline and qualification |
| Service / Package | Configurable catalog and commercial terms |
| Agreement / ScopeVersion | Accepted terms, scope, deliverables, and change history |
| Project / Campaign | Delivery containers linked to client and scope |
| Task / Dependency | Work assignment, state, due date, and dependency graph |
| AgentProfile / AgentRun | Role configuration and a specific runtime execution |
| Message / Artifact | Task-scoped collaboration and versioned work products |
| Approval / Decision | Human authorization bound to a precise object/action |
| Integration / CredentialRef | Connection metadata and secure secret reference |
| Execution / ExternalEvent | Requested action, platform response, idempotency, and reconciliation |
| Metric / Report | Time-bounded observations, calculations, and client reporting |
| AuditEvent | Append-only record of security and business-critical events |

Every client-owned entity must carry an enforceable client/workspace boundary. Never authorize solely because a request supplies a matching `client_id`, `project_id`, or `agent_id`.

## 10. Security, privacy, and reliability requirements

- Authenticate humans and service identities; authorize every read and write server-side.
- Enforce workspace and client isolation in repositories/queries, not only in UI filters.
- Keep secrets in a dedicated encrypted credential store; ordinary database records contain references only.
- Redact secrets and unnecessary personal data from logs, model context, traces, and error messages.
- Validate and size-limit all external input; treat uploaded files, client prompts, and retrieved content as untrusted.
- Use idempotency for intake, task creation, approval consumption, and external execution.
- Use bounded retries with backoff only for retryable failures; never blindly retry non-idempotent publication or spending.
- Use an outbox/reconciliation pattern so persisted state and emitted events do not silently diverge.
- Record actor, authorization decision, before/after state, correlation ID, and external response for sensitive actions.
- Define retention, export, deletion, and backup/restore policies before production use.
- Test restore procedures, not only backup creation.

## 11. Integration strategy

Integrations are adapters behind a common permission and execution boundary. Initial candidates may include:
- communication: email and approved messaging providers;
- publishing: social platforms and content management systems;
- paid media: advertising platforms;
- analytics: web analytics, conversion, and reporting sources;
- work assets: cloud files and design tools;
- CRM and billing systems.

For every adapter, document provider, supported operations, OAuth/credential scopes, data accessed, rate limits, webhook validation, idempotency behavior, sandbox/test path, failure modes, and disconnect/revocation procedure.

A connector must pass a live connection test and permission review before the UI labels it connected. No provider is assumed available merely because it appears in this list.

## 12. Observability and agency control room

The Owner's control room should surface:
- leads awaiting qualification;
- proposals awaiting owner/client decision;
- active clients, projects, and campaigns;
- overdue, blocked, failed, and review-pending tasks;
- agent runs, tool calls, retries, and token/cost consumption;
- approvals awaiting action and approvals nearing expiry;
- spend against approved limits;
- integration health and credential expiry;
- client KPI trends and reporting deadlines.

Dashboards must show data freshness and source. An empty panel must not imply zero activity when data collection is disconnected.

## 13. Delivery roadmap and implementation gates

### Gate 0 — Operating model approval
- Owner approves this model, service catalog boundaries, approval classes, and initial target client journey.
- Resolve open policy decisions before schema/API implementation.

### Phase 1 — Agency operations foundation
- CRM: clients, contacts, leads, opportunities.
- Service catalog, proposal drafts, scope versions, and acceptance records.
- Projects, tasks, dependencies, deliverables, and activity history.
- Server-side client/workspace authorization and audit events.
- Migration, backup, restore, and data-retention tests.

**Exit criteria:** a human-operated agency can manage a client from lead through scoped delivery without claiming autonomous agents or external integrations.

### Phase 2 — Shared context and coordination
- Client knowledge base and artifact/version management.
- Structured task/message contracts and orchestration state machine.
- Chief of Staff coordination queue, specialist work requests, retries, and escalation.
- Role-specific permissions and workload visibility.

**Exit criteria:** every assignment and result is persisted, attributable, traceable, and recoverable after restart.

### Phase 3 — Real agent runtime
- Agent profiles with explicit model, instructions, tool grants, and resource limits.
- Isolated execution sessions, context assembly, structured outputs, and run lifecycle.
- Prompt-injection defenses and untrusted-input boundaries.
- Evaluation suite for role quality, policy compliance, and failure recovery.

**Exit criteria:** each enabled agent passes role-specific evaluations and cannot exceed its granted authority.

### Phase 4 — Controlled integrations and marketing delivery
- Adapter framework and first verified provider integrations.
- Approval-bound execution, idempotency, reconciliation, and rollback/compensation where possible.
- Content calendar, campaign workflows, publishing, paid-media controls, and analytics.

**Exit criteria:** a complete test campaign can move from approved brief to verified external result with auditable approvals and spend controls.

### Phase 5 — Production readiness
- Security review, tenant-isolation tests, load/reliability tests, backup restore drill.
- Monitoring, alerting, incident response, retention and deletion workflows.
- Operational runbooks, service limits, support procedures, and release gate.

**Exit criteria:** all production release criteria are evidenced; CI success alone is insufficient.

## 14. Decisions required from the Agency Owner

The following are deliberately left configurable and must be decided before the relevant implementation:
1. Initial target customer segments and supported geographies.
2. Initial service families and whether pricing is fixed, retainer, project-based, or hybrid.
3. Who may act as Client Approver and how acceptance is recorded.
4. Which external actions always require Owner approval versus delegated approval.
5. Initial integrations and the minimum scopes permitted for each.
6. Client data retention, deletion, and export policy.
7. Currency, tax handling, billing workflow, and separation of agency fees from media spend.
8. Whether the first release is single-agency/single-workspace or supports multiple agency workspaces. Client isolation is required either way.

## 15. Definition of done for the operating model

This specification is ready to guide implementation when:
- the Agency Owner approves the client journey and authority matrix;
- service families and scope/acceptance rules are selected;
- task, deliverable, campaign, and approval states are accepted;
- the first release's entities and client-isolation model are agreed;
- initial integration candidates and external-action policies are selected;
- unresolved decisions are recorded rather than silently assumed.

## 16. Current implementation boundary

At the current repository baseline, verified capabilities include the bilingual agency workspace, an eight-role marketing team directory, marketing request intake, local SQLite persistence, and WebSocket events. The application also provides a human review/approval interface for consequential action requests. This is a **UI-level governance checkpoint only**; it must not be represented as an authenticated or security-enforced owner approval gate.

The current approval interaction records a human decision through the application flow and emits an application event. The evidence reviewed for this document does not establish that the server authenticates the approver, authorizes the approver against an Agency Owner permission, binds the decision to an immutable external-action payload, or enforces the decision at an external execution boundary. Therefore, the current implementation must not be relied upon to authorize or protect external actions.

**Required future enforcement:** before any external execution is implemented, the server-side execution boundary must independently authenticate the acting human/service identity, authorize the required approval role and client scope, verify that approval is current and bound to the exact action/change-set (including target and material parameters), enforce expiry and one-time/idempotent consumption, and persist an auditable decision. A UI button, client-supplied approval flag, WebSocket event, or successful review submission alone must never authorize execution. If any check is missing or fails, the action must fail closed.

The message and task structures in Section 7 are **operating contracts**: they define conceptual responsibilities, information categories, and collaboration semantics. They are not complete API schemas or validated wire contracts. Before implementing an Orchestration API, define field types, required/optional/nullability rules, validation constraints, versioning and compatibility policy, authorization context, size limits, error model, timeout/expiry semantics, retryability, idempotency behavior, and ownership/lease handoff rules in versioned machine-readable schemas with contract tests.

The following remain future work until implemented and tested: server-side approval authorization/enforcement, CRM, client/project/campaign/task management, shared knowledge, independent agent runtimes, agent-to-agent orchestration, secure credential vault, verified provider integrations, external campaign execution, analytics/reporting, and production operations controls.

The following remain future work until implemented and tested: CRM, client/project/campaign/task management, shared knowledge, independent agent runtimes, agent-to-agent orchestration, secure credential vault, verified provider integrations, external campaign execution, analytics/reporting, and production operations controls.

This document is an operating specification, not evidence that those capabilities exist.
