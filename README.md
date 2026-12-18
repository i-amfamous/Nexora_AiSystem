# Nexora: Unified Business Operating Platform

Nexora is a modular Node.js/TypeScript backend plus one shared web frontend for workspace
management, people, customers, sales, inventory, finance, tasks, the unified inbox, workflow
automation, six predefined AI agents, analytics, integrations, notifications and audit. The web
browser and the Windows/macOS Electron wrappers all load the **same backend-served UI**; there is
no second client database.

## Architecture

* `src/`: one deployable modular monolith: `core/` (auth, RBAC, store, queue, crypto, events,
  webhooks, AI orchestrator), `modules/` (business domains) and `api/` (versioned REST router and
  OpenAPI generator). `src/server.ts` listens on port 4000 by default.
* `interface/`: dependency-free responsive UI served by `src/app.ts`; the same files are loaded
  by Electron from `PUBLIC_URL`. It is never copied into the desktop package.
* Persistence: development uses `DATA_STORE=file` (`FileStore`, `.data/nexora.json`) and an
  in-process store-persisted queue. Production is fail-fast: `DATA_STORE=postgres` with
  `DATABASE_URL` selects the tenant-scoped `PostgresStore`, and `QUEUE_DRIVER=redis` selects the
  BullMQ worker while mirroring job state into the Store for monitoring/retry. `db/schema.sql` and
  `npm run migrate` define the PostgreSQL schema (RLS, indexes, functions). The PostgreSQL,
  Redis and SMTP integrations have not been exercised against live services in this environment
  (no local `psql`, Redis, SMTP credentials or Docker daemon), so validate them in staging.
* Realtime: WebSocket events are attached to the same HTTP server, so authorised changes can be
  broadcast to connected clients.
* Packaging: multi-stage `Dockerfile`, `docker-compose.yml` (backend healthcheck, file-store
  volume, PostgreSQL container and optional one-shot migration), and `desktop/` Electron wrappers.

## Quick start

```bash
npm ci
npm run build
npm start
```

Open <http://localhost:4000>. With no `NODE_ENV`, the server runs locally and starts with an empty
workspace: register your first business and owner account from the sign-in screen.
`npm run dev` runs TypeScript in watch mode; rebuild and restart to pick up changes.

### Configuration

All runtime settings and secrets are read from environment variables. The server and CLI scripts
automatically load `.env` from the repository root (or the file named by `ENV_FILE`) without
overriding values already set in the shell. `.env` and `.env.*` are gitignored; only `.env.example`
is tracked. Generate secrets locally with `openssl rand -base64 48`, and never commit them.
Set `NEXORA_SKIP_DOTENV=1` to disable file loading (used by the automated tests).

### Production

Production refuses to start unless real backing services and unique secrets are configured. Copy
`.env.example` to `.env`, replace every placeholder, apply the schema, then start the stack:

```bash
cp .env.example .env
# set POSTGRES_PASSWORD, SESSION_SECRET, WEBHOOK_SECRET, FILE_ENCRYPTION_KEY,
# SMTP_URL, PUBLIC_URL and CORS_ORIGIN to real values
npm run build
npm run migrate -- --check
docker compose --profile migrate run --rm migrate
docker compose up -d
```

Required production settings: `DATA_STORE=postgres`, `DATABASE_URL`, `QUEUE_DRIVER=redis`,
`REDIS_URL`, `SMTP_URL`, `PUBLIC_URL`, `CORS_ORIGIN`, `SESSION_SECRET` (32+ chars),
`WEBHOOK_SECRET` (24+ chars) and `FILE_ENCRYPTION_KEY` (32+ chars). Placeholder secrets are
rejected, `REQUIRE_HTTPS=true` is forced and demo seeding is disabled. Newly registered
workspaces receive structural defaults (roles, departments, channels, agents, integrations) but
no demo customers, users, conversations or statistics. The public `/api/v1/config` endpoint reports
`demoMode:false`, and the web login form does not prefill demo credentials.

### Registering the first workspace

No account, customer or credential is preloaded. Register the owner from the sign-in page or with
`POST /api/v1/auth/register`; the server creates the workspace with structural defaults only.
The client starts with an empty `window.NX` shell and receives all records from the authorised
`/api/v1/bootstrap` endpoint. Password resets are returned/printed locally instead of emailed in
development.

New local file-store workspaces receive 50 linked sample records across customers, products, orders,
invoices, payments and expenses. Set `SEED_DEMO=false` to opt out. Production and PostgreSQL
workspaces do not receive sample records. To grow an existing sample-only local workspace to 1,000
records, run `npm run seed:demo -- <workspace-id>`; use `50` as a third argument to cap it at 50.
The helper refuses to mix samples into workspaces containing non-sample business records.

### API documentation

* Machine-readable OpenAPI 3.1 specification: [`docs/openapi.json`](docs/openapi.json)
  (also served at `/openapi.json`).
* Regenerate after changing routes with `npm run openapi` (run `npm run build` first).
* All business endpoints are under `/api/v1`; `GET /api/v1/health` and `GET /api/v1/config` are public.

### Tests

```bash
npm test
```

Runs `npm run build` then `node --test tests/*.test.js` (11 files, 27 tests): business rules (order lifecycle and stock, purchasing, payments, approvals, workflows, AI replies and escalation, scheduler, role-filtered data), API/auth/RBAC/
tenant isolation, durable queue behaviour, endpoint contracts, customer notes, CSV exports,
file encryption, monitoring, signed-webhook/realtime/AI-approval security, production fail-fast,
and a whole-system sweep that checks exact router/OpenAPI parity with the checked-in spec,
HTTP-calls every documented operation, exercises generic CRUD for every creatable resource,
verifies every UI trigger/handler and `NXApi` export, and renders every route in jsdom.
These are Node-level integration and DOM tests, not real-browser or live-service tests; PostgreSQL,
Redis, SMTP, and signed desktop installers still need staging validation.

### Migrations

```bash
npm run build
npm run migrate                 # prints SQL when DATABASE_URL is unset
DATABASE_URL=postgresql://... npm run migrate   # applies schema via host psql
npm run migrate -- --check      # verifies required schema statements
```

Apply the migration before setting `DATA_STORE=postgres`; the adapter seed step assumes the schema
exists. In Docker, use the one-shot service below so `psql` runs inside the postgres image, not on
the host.

### Backups and recovery

```bash
npm run backup                         # writes .data/backups/<UTC stamp>/
npm run restore -- .data/backups/<stamp> --confirm
```

`scripts/backup.sh` copies the file store and, when `DATABASE_URL` is set, creates a `pg_dump`
custom-format dump if `pg_dump` is available. `scripts/restore.sh` takes a pre-restore copy of the
file store and requires `--confirm`. In production the backend starts a scheduler using
`BACKUP_INTERVAL_HOURS` (default 24; set `0` to disable) that runs this same script. Backup
ACLs and a formal recovery drill remain deployment work.

### Docker

```bash
cp .env.example .env            # then replace every required placeholder
npm run docker:build            # docker compose build backend
docker compose --profile migrate run --rm migrate   # apply db/schema.sql
npm run docker:up               # starts backend, PostgreSQL and Redis on :4000
npm run docker:down             # stops the stack; named volumes are retained
```

The backend image is non-root, uses production dependencies only, includes `interface/`,
`docs/` and `db/`, exposes 4000 and healthchecks `/api/v1/health`. Compose runs in production
mode with PostgreSQL (`postgres-data`), Redis (`redis-data`) and the file/backup volume
(`nexora-data`). It refuses to start unless `POSTGRES_PASSWORD`, `PUBLIC_URL`, `CORS_ORIGIN`,
`SESSION_SECRET`, `WEBHOOK_SECRET`, `FILE_ENCRYPTION_KEY` and `SMTP_URL` are set in `.env`.

### Desktop

Start the backend first, then:

```bash
npm run desktop:dev              # Electron window pointed at PUBLIC_URL
npm run desktop:build:win        # unsigned NSIS installer in desktop/dist/
npm run desktop:build:mac        # unsigned .dmg/.zip in desktop/dist/
```

`PUBLIC_URL` can point at any hosted backend (or be passed as `--public-url=https://...`). The
wrapper has native window/menu behaviour, reload/back/forward, origin-checked `http:`/`https:`
external links opened in the OS browser, and a documented preload allowlist. It does not bundle
`interface/` or a database. Production installers require the organisation's signing/notarisation
credentials (`CSC_LINK`/`CSC_KEY_PASSWORD`, `APPLE_ID`/`APPLE_TEAM_ID`/
`APPLE_APP_SPECIFIC_PASSWORD`); unsigned local builds remain the default. Auto-update is not
configured; see [`desktop/README.md`](desktop/README.md).

## Business rules enforced by the server

The UI never decides a business outcome; these rules live in the backend modules and are covered by `tests/logic.test.js`.

* **Records.** Generic `PATCH` cannot change fields owned by a module (order totals and status, stock, invoice balances, payment verification, approval status, employee role and access). The error names the action to use instead.
* **Orders.** Draft, On hold, Confirmed, Processing, Out for delivery, Delivered and Cancelled, with only valid moves allowed. Confirming takes stock out and records a sale movement; cancelling needs a reason and returns the stock. Orders that are short of stock are held and confirmed automatically when stock arrives. Customer lifetime value and order counts are recalculated from orders.
* **Purchasing.** Requests are created as pending, decided by someone other than the requester (a reason is required to reject), and received into stock with movements that reference the request.
* **Finance.** An order can only be invoiced once, for its own total. Manual payments need a reference, cannot exceed the balance and stay unverified; verification needs a connected payment provider. Invoices become Overdue after their due date. Expenses above the workspace threshold (default 1,000) wait for approval.
* **Approvals.** Approving runs the action through its owning module (AI proposals, paused workflows, expenses). If the action fails, the approval stays pending.
* **Inbox and AI.** Replies go to the customer's phone or email for that channel, wait if the channel is disconnected, and respect WhatsApp's 24-hour window. A person replying takes the conversation over. The Customer Support Agent answers AI-mode conversations from product and order records only, and hands payments, refunds, complaints and anything it cannot answer to the least busy person who can reply. Agent limits apply per agent.
* **Workflows.** Triggers include customer, order, stock, invoice, payment, task deadline and a daily 08:00 schedule. Workflows set to stop for approval pause until approved. Run statistics, failures and retries (with the original event) are recorded.
* **Access.** `/bootstrap` sends each role only the data it may read. Invited people sign in with their temporary password and must change it. Only the owner can grant the administrator or finance role, and nobody can change the owner or their own access.
* **Dashboards.** Sales, orders, conversations and AI-handled series are calculated from records in the business time zone.

## SRS v2.0 coverage: 19-row checklist

The detailed FR-01..FR-15, NFR-01..NFR-41 and section-by-section matrix is in
[`docs/SRS-coverage.md`](docs/SRS-coverage.md). Statuses are intentionally conservative.

| # | Area | Status | Note |
|---|---|---|---|
| 1 | FR-01 Business workspace | Implemented | Registration, settings and tenant-scoped data; development file store or required production PostgreSQL store. |
| 2 | FR-02 Authentication | Implemented | scrypt passwords, signed sessions, RBAC, SMTP reset links/invitations in production and clean new workspaces. |
| 3 | FR-03 Departments/employees | Implemented | Invite, roles, permissions, status changes and audit events. |
| 4 | FR-04 Unified communication | Partial | Inbox, adapters and signed webhooks work; live provider credentials/templates are not configured. |
| 5 | FR-05 Customers | Implemented | CRUD, conversation and internal notes, tags, identifiers, history and duplicate detection. |
| 6 | FR-06 Sales/orders | Implemented | Leads, activities, server-calculated order totals, history and reports. |
| 7 | FR-07 Inventory | Implemented | Products, movements, thresholds, suppliers, purchase requests and stock guards. |
| 8 | FR-08 Finance | Implemented | Invoices, payments, expenses, summaries and provider-webhook verification path. |
| 9 | FR-09 Tasks | Implemented | Assignment, deadlines, priority, statuses, overdue flags and activity. |
| 10 | FR-10 Workflow engine | Implemented | Triggers, conditions, actions, approvals, retries and idempotency; BullMQ/Redis queue in production, in-process queue in development. |
| 11 | FR-11 AI agents | Implemented | Six agents with tool allowlists, limits, escalation, logs and a replaceable provider. |
| 12 | FR-12 Analytics | Implemented | Dashboards, date filters, charts, authoritative dataset CSV exports, structured logs, monitoring and traceable AI summaries. |
| 13 | FR-13 Integrations | Partial | Connect/disconnect/sync UI and APIs exist with encryption helpers; no OAuth flows or managed secret store. |
| 14 | FR-14 Notifications | Partial | In-app and OS desktop notifications plus production SMTP for resets/invitations; no SMS or general broadcast delivery. |
| 15 | FR-15 Audit | Implemented | Broad activity coverage with read/export API; not an immutable audit store. |
| 16 | NFR-01..NFR-41 | Partial | Security, validation, modularity, docs, responsive UI, fail-fast config, Redis queue, scheduled backups, structured logs and monitoring are covered; SLOs, managed infrastructure, recovery drills and formal accessibility testing remain. |
| 17 | SRS §§5-7 Cross-platform, NFRs, architecture | Partial | Shared backend UI, Electron wrappers, WebSockets and production Redis/BullMQ workers; unsigned/no auto-update and no measured SLOs remain. |
| 18 | SRS §§8-11 Database, API, UI, security | Partial | RLS schema, tenant-scoped PostgreSQL adapter, OpenAPI REST API, complete UI, RBAC and require-HTTPS enforcement exist; adapter needs staging validation. |
| 19 | SRS §§12-15 Deployment, testing, MVP, acceptance | Partial | Production compose with PostgreSQL/Redis, CI workflow, backups/restore and eight automated test suites added; no live staging validation, recovery drill, E2E/cross-platform CI or signed installers. |

## Known limitations

* PostgreSQL, Redis/BullMQ and SMTP delivery are implemented and fail-fast in production, but have
  not been validated against live services in this environment. Validate them in staging.
* Electron installers remain unsigned unless signing credentials are supplied, and auto-update is
  not configured.
* No external channel-provider credentials, Sentry/OpenTelemetry SDK exporters or managed secret
  store are bundled. Structured JSON logs and `/api/v1/config` are available.
* Production TLS termination, staging environments, a recovery drill, measured SLOs and
  E2E/cross-platform test automation remain deployment work.
