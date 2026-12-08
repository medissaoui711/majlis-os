# Majlis OS

**AI-Powered Digital Marketing Agency OS — Bilingual EN / AR (RTL)**

Majlis OS is the operating workspace for a digital marketing agency. The Agency Owner retains final authority over consequential actions. The current implementation includes a local CRM foundation and the existing agency intake/review workspace.

## Current capabilities

- Bilingual English / Arabic workspace with RTL support.
- Local-only authentication with owner bootstrap, sessions, CSRF protection and server-side workspace authorization.
- CRM Leads pipeline: capture, qualification, duplicate checks, assignment, contact links and conversion.
- Client and Contact records with relationship management and owner-managed client access grants.
- Opportunity pipeline with commercial details, stage history and owner-controlled win/reopen actions.
- Activities and follow-ups linked to Leads, Clients, Contacts or Opportunities.
- Workspace permission grants, audit log, idempotent mutations and optimistic concurrency.
- Persistent local SQLite storage and existing realtime intake events.

The eight marketing role definitions do not by themselves mean that eight independent autonomous agents or an agent-to-agent runtime are implemented. Services & Offers, Projects & Tasks, Shared Brain, Agent Orchestration and Marketing Integrations remain later roadmap milestones.

## Requirements

- Node.js 22
- npm
- A local installation. The HTTP server binds to `127.0.0.1`; it is not configured as an internet-facing service.

## Installation and first-owner setup

```bash
npm ci
```

Configure these environment variables before the first start:

| Variable | Requirement |
|---|---|
| `MAJLIS_DATA_DIR` | Optional. SQLite data directory. If omitted, the OS-specific application-data directory is used. |
| `MAJLIS_SECURITY_ANCHOR_PATH` | Required. Path to the security-anchor file on a separate filesystem/volume from `MAJLIS_DATA_DIR`. |
| `MAJLIS_SECURITY_ANCHOR_KEY` | Required. Base64url-encoded random key of at least 32 bytes. Store it in the host's protected secret store; do not commit it or place it in the SQLite backup. |
| `PORT` | Optional. Defaults to `4181`. |
| `MAJLIS_RECOVERY_SECRET_TTL_HOURS` | Optional. Recovery-secret lifetime; defaults to 72 hours. |

The anchor path and key must remain stable across restarts. Generate a key with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` and store it in the host's protected secret store. If the anchor is missing, invalid, on the same volume as SQLite, or inconsistent with the database generation, authenticated CRM access fails closed. On Windows, place the anchor on a volume separate from the SQLite data volume (for example, use `E:\MajlisOS\Security\anchor.json` only when the database resides on another volume).

With the server stopped, initialize the first Agency Owner:

```bash
npm run owner:bootstrap
```

The command requires an interactive local terminal. It prompts for the owner identity and password and displays a one-time recovery secret. Store that secret offline; it is not recoverable from the password database.

To provision a non-owner workspace member, stop the server and run:

```bash
npm run member:create
```

The command authenticates the Agency Owner locally, then creates a Sales, Agency Operator, Client Approver or Client Contributor account. Share the initial credentials through a separate secure channel. There is no public self-registration endpoint.

## Run the application

```bash
npm run dev
```

Open [http://127.0.0.1:4181](http://127.0.0.1:4181).

For a production asset build:

```bash
npm run build
```

Then set `NODE_ENV=production` in the process environment before starting the server. PowerShell:

```powershell
$env:NODE_ENV = 'production'
npm start
```

Bash:

```bash
NODE_ENV=production npm start
```

The application remains loopback-only. A production deployment topology, external TLS termination and remote access are not included in this CRM slice.

## Backup and recovery

Stop the server before running database administration commands; the SQLite data-directory lock prevents concurrent access.

Create a verified backup on a separate volume:

```bash
npm run db:backup -- <destination-on-separate-volume>
```

The command writes the SQLite backup and a `.sha256` manifest. It refuses a destination inside the live data directory, on the same filesystem/volume, or where either output already exists.

`npm run owner:recover` is an interactive owner-credential recovery procedure. It verifies a supplied backup and rotates the owner password/recovery secret while advancing the external security anchor. **It does not itself restore a SQLite database file.** A stale backup whose security generation does not match the external anchor fails closed; perform a tested restore-forward procedure before treating an old backup as recoverable.

A real separate-volume backup and restore drill, including the target Windows host and external-anchor recovery path, remains an operational acceptance gate.

## Verification

```bash
npm run typecheck
npm test
npm run build
```

CI runs these checks on Ubuntu and Windows. Green CI does not replace target-host synchronization, backup/restore drills, security review or user acceptance testing.

## Data compatibility

Historical security-review records remain in the existing SQLite database. New security-council requests are not accepted or exposed by the active application API. Existing rows are not deleted by the CRM migration.

## License

MIT
