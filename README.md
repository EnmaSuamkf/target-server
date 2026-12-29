# Target Report Server

Central server + React dashboard for **The Target Project**. It receives activity
batches from Target instances (the report-to-server client built into the target
hub) and visualises workflows, steps, token usage and errors.

Wire contract it implements: `docs/report-server.es.html` §7 in the target repo.

## Open source

target-server is open source under the [MIT License](LICENSE). Everyone may run
their own: the steps are in [Run it on your own machine](#run-it-on-your-own-machine),
and nothing has to be asked of anyone for that. The server deployed at
https://targetworkflows.com is optional; to ask for access to it, see
[The public page and the access form](#the-public-page-and-the-access-form).
Contributions are welcome: see [Contributing](#contributing).

## Codex workflows

Select a connected client that advertises `codex` as installed. The client
runs remote workflows in Docker. Its bridge must include `spawn:codex`.
The dashboard groups usage by thread and displays standalone sessions separately.
The context meter uses the main thread. The total includes all sessions.
See the [integration report](QA/codex/report.html).

## Requirements

- Node.js **≥ 24** (see `.nvmrc`). The server uses **two runtime dependencies**
  (`joi` for request validation, `nodemailer` for invitation/recovery mail);
  everything else is builtins — especially **`node:sqlite`**, which does **not**
  exist on Node 18 or 20. The dashboard build (Vite 7) also requires Node
  **20.19+** or **22.12+**, so use **24** for both server and UI.

If `npm start` fails with `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`, your shell
is on an old Node (e.g. 18.x from the system package manager). Upgrade:

```bash
nvm install 24 && nvm use 24    # nvm — repo includes .nvmrc
# or: fnm install 24 && fnm use 24
node --version                  # must show v24.x.x
```

`npm run start` runs `scripts/check-node.mjs` first and prints these hints when
the version is too low.

## Run it on your own machine

Clone the repository and start the server (Node 24, see [Requirements](#requirements)):

```bash
git clone https://github.com/EnmaSuamkf/target-server.git
cd target-server
npm ci
npm run ui:install
export TARGET_DEVICE_LINKING_MODE=optional
npm start
```

The server listens at http://127.0.0.1:8900. Open it in the browser: that is the
dashboard. Its first administrator account is the one described in [Run](#run).
On PowerShell, set the variable with `$env:TARGET_DEVICE_LINKING_MODE = "optional"`
before `npm start`.

To link a Target hub to your server, start the hub (see the
[hub's instructions](https://github.com/EnmaSuamkf/target#run-it-on-your-machine)),
then, in the hub, open Settings → **Optional server connection** → **Connect with
my server**, and enter the address of your server, `http://127.0.0.1:8900`. The hub
asks you to approve the link in your browser. Linking is described in
[Optional linked devices](#optional-linked-devices).

Nothing else is needed: the hub and your server work on your machine without any
access to the deployed server.

## The public page and the access form

At the root of targetworkflows.com a visitor who is not signed in sees the public
page: what Target and target-server are, how to run them, and an access form for
the deployed server. The page is in Spanish and in English (the selector at the top
right; `?lang=es` or `?lang=en` also work). Its **Log in** button goes to
`/login`, and whoever is signed in sees the dashboard at `/`.

The page is served only when the server decides so: `TARGET_LANDING=1` turns it on
and `TARGET_LANDING=0` turns it off. Without the variable it is on only when the
server's public URL is on `targetworkflows.com`. When it is off, `/` is the dashboard
and the page's files and the form's address answer 404.

The form sends a request to `POST /api/access-requests`. The server checks it with
the same rules as the browser, sends at most three requests per visitor per hour and
twenty per UTC day for the whole server, and sends one mail for each accepted request
to `CONTACT_TO_EMAIL` (or `TARGET_SUPERUSER_EMAIL`), with the visitor's address as
Reply-To. It stores nothing in the database; only a keyed hash of the visitor's
address is kept in memory, for an hour.

The limit per visitor counts the address that Cloudflare writes in `CF-Connecting-IP`
(on Render every request reaches the server through Cloudflare, and a visitor cannot
write that header). Turn the page on (`TARGET_LANDING=1`) only on a server that is
behind Cloudflare: on any other, a client could send its own `CF-Connecting-IP` and
get a new allowance each time, and use up the twenty requests of the day.

To change the page's texts, see [`landing/README.md`](landing/README.md): every text
is in one place in `landing/page.mjs`, and the browser's rules are in
`landing/assets/access-rules.mjs`.

## Run

```bash
nvm use                   # optional — picks Node 24 from .nvmrc
npm ci                    # joi + nodemailer
npm run ui:install        # installs the dashboard's dependencies, then builds it
npm start                 # or: node server.mjs
```

Sign in at **http://127.0.0.1:8900/** with the seeded admin account
(`admin@admin.com` / `password-target-server` on a fresh database). Change that
password before deploying — the server refuses to start on a public bind while
the published default is still in place.

`npm run build` (ui/src → public/dist) on its own is enough after a UI change;
`ui:install` runs it for you. `public/dist` is gitignored, so a `git pull` that
touches `ui/` leaves the built bundle behind — the server notices and refuses to
serve a stale dashboard, telling you to rebuild rather than showing you an old
one. Set `TARGET_SKIP_UI_STALE_CHECK=1` to serve it anyway.

Then open the dashboard at **http://127.0.0.1:8900/**.

The API (`/ingest`, `/api/*`, `/health`) works without building the UI — the
server only needs `public/dist` to serve the dashboard, and says so in the
browser if it is missing or out of date.

While working on the dashboard, `npm run ui:dev` serves it on
**http://127.0.0.1:5174/** with hot reload, proxying `/api`, `/health` and
`/ingest` to the running server on 8900 (override with `VITE_SERVER_ORIGIN`).

Configuration (env vars):

| Var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8900` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address |
| `TARGET_INGEST_TOKEN` | _(empty)_ | If set, `POST /ingest` requires `Authorization: Bearer <token>` |
| `TARGET_SERVER_DB` | `./target-server.db` | SQLite file for the default organization |
| `TARGET_CONTROL_DB` | `control.db` next to `TARGET_SERVER_DB` | Control-plane SQLite (orgs, directories, Superusers, JWT secret) |
| `TARGET_SKIP_UI_STALE_CHECK` | _(empty)_ | If set, serve `public/dist` even when it is older than `ui/` |
| `TARGET_AUTH_SECRET` | _(generated + stored in DB)_ | HS256 signing key for sessions |
| `TARGET_AUTH_TTL_HOURS` | `8` | Access-token lifetime |
| `TARGET_AUTH_SECURE_COOKIE` | auto | Add `Secure` to the session cookie (on when `TARGET_PUBLIC_URL` is `https://`) |
| `TARGET_PUBLIC_URL` | `http://HOST:PORT` | Origin for emailed setup/reset links (**required** on a public bind) |
| `TARGET_SMTP_URL` | _(empty)_ | `smtp(s)://user:pass@host:port` — **required** on a public bind (unless `TARGET_ALLOW_FILE_MAIL=1`) |
| `TARGET_MAIL_FROM` | `target-server@localhost` | Envelope / From address |
| `TARGET_MAIL_TRANSPORT` | auto | Force `smtp` \| `file` \| `noop` (file is the local default) |
| `TARGET_ALLOW_FILE_MAIL` | `0` | Allow file/noop mail transport on a public bind |
| `TARGET_SEED_ADMIN_PASSWORD` | published default | Password used only when seeding `admin@admin.com` on an empty database. A password later changed by the admin survives restarts. A public bind refuses to start while the published default is still in place. |
| `TARGET_TRUST_PROXY` | `0` | Use the last hop of `X-Forwarded-For` for rate limiting (only behind a trusted proxy) |
| `TARGET_AUTH_DISABLED` | `0` | Skip the API auth guard (local dev/tests only; refused on a public bind) |
| `TARGET_DEVICE_LINKING_MODE` | `legacy` | Device-link rollout: `legacy` keeps current ingest/sync, `optional` accepts linked and legacy hubs, `required` rejects unlinked ingest/sync |
| `TARGET_GOOGLE_CLIENT_ID` | _(empty)_ | Google OAuth Web client ID — when set with `TARGET_GOOGLE_CLIENT_SECRET`, enables **Sign in with Google** |
| `TARGET_GOOGLE_CLIENT_SECRET` | _(empty)_ | Google OAuth client secret (**never commit**; set in Render or local env only) |
| `TARGET_MULTI_ORG` | `0` | `1` enables db-per-org isolation (`TARGET_DEVICE_LINKING_MODE=required` is then mandatory). See [`docs/multi-org.md`](docs/multi-org.md). |
| `TARGET_SUPERUSER_EMAIL` | _(empty)_ | If set, creates a pending control-plane Superuser (idempotent) and emails a one-time setup link. Never seeds a Superuser password. Local file mail vs Render Resend: [`docs/multi-org.md`](docs/multi-org.md#superuser-bootstrap-local-vs-render). |
| `TARGET_DEFAULT_ORG_SLUG` | `default` | Slug for organization id `default` on first boot only |
| `TARGET_SECRETS_KEY` | _(empty)_ | 64 hex characters (32 bytes) that encrypt stored secrets (OTLP export headers) with AES-256-GCM. Generate with `openssl rand -hex 32`. **Never commit it and keep it different from `TARGET_AUTH_SECRET`.** Without it the OpenTelemetry export cannot be enabled and secrets are not saved. See [`docs/otel-export.md`](docs/otel-export.md). |
| `TARGET_SECRETS_KEY_PREVIOUS` | _(empty)_ | The old key during a rotation; used only to decrypt values written before the switch |
| `TARGET_SECRETS_DEV_KEY` | `0` | `1` generates a key file (`.target-secrets.key`, mode 0600) next to the database when `TARGET_SECRETS_KEY` is unset. Loopback binds only; ignored on a public bind |
| `TARGET_OTEL_ALLOW_PRIVATE` | `0` | `1` lets an organization's OTLP endpoint use `http` and localhost/private addresses (local Langfuse, otel-lgtm). Off by default to block SSRF |
| `TARGET_OTEL_INTERVAL_SECONDS` | `10` | How often the OTLP export worker drains the outbox; `0` turns the timer off |
| `TARGET_OTEL_OUTBOX_MAX_AGE_DAYS` | `7` | Outbox rows older than this are dropped, whatever their status |

## Authentication

JWT sessions in an `httpOnly` cookie (Bearer header also accepted). Every
`/api/*` route except `/api/auth/*` requires a signed-in operator.
`POST /ingest` keeps its own `TARGET_INGEST_TOKEN` and is unchanged.

Human accounts live under `/api/auth/users` — distinct from `GET /api/users`,
which still lists reporting instance display names.

Roles are dynamic and permissions are enforced by the backend. The protected
organization `admin` role has every org-scoped permission; editing/deleting it,
removing the last administrator in that org, and deleting/changing your own
account are blocked. Platform Superuser is a control-plane account (not a
permission id) bootstrapped with `TARGET_SUPERUSER_EMAIL`. See
[`docs/rbac.md`](docs/rbac.md) for Superuser vs Organization Admin, the
permission catalogue (grouped by server vs client scope), `{ user, catalog }`
session payload, 401/403 semantics, role API and invitation flow. One process
can host many isolated orgs ([`docs/multi-org.md`](docs/multi-org.md)); one
operator email may belong to several orgs (memberships + org switch). A
Superuser can disable, re-enable or delete (archive to `deleted-orgs/`) an org
from the Organizations tab or `PATCH` / `DELETE /api/platform/orgs/:id`
([`docs/multi-org.md`](docs/multi-org.md#disabling-and-deleting-an-organization)). Superuser
emails stay exclusive. Client-scoped
IDs use the `client.` prefix (for example `client.read`,
`client.workflows.create`); older `remote.*` rows are remapped when the
database is opened. Resource domains use `create` / `edit` / `delete` /
`import` / `export` — not the retired `remote.templates.manage`,
`remote.tcp-tools.manage` or `remote.rci.manage`.
Linked hubs pull a role-filtered catalog through `GET /api/sync/catalog`
(`catalog-sync/v1`); see [Catalog pull](docs/remote-sync.md#catalog-pull-catalog-syncv1).
Pipelines (YAML jobs that a hub runs as command steps in a workflow) are stored in
the catalog and synced to hubs that advertise the `pipelines` capability; see
[`docs/pipelines.md`](docs/pipelines.md).

Token cost reporting (per-organization price table, estimated cost per workflow,
Settings tab) is documented in [`docs/pricing.md`](docs/pricing.md).

First run on a fresh database seeds `admin@admin.com`. Invite additional
operators from the **Users** panel. Local/CI defaults write `.mail-outbox/*.eml`
instead of using SMTP (or use Resend/SMTP in production).

### Optional linked devices

The device-link protocol is documented in
[`docs/device-linking-v1.md`](docs/device-linking-v1.md). A hub starts the
link, opens a browser for a signed-in human to approve it, then receives a
device credential once. Dashboard credentials are never copied to a hub.

Deploy progressively:

1. Keep `TARGET_DEVICE_LINKING_MODE=legacy` on an existing installation; this
   is the default and does not alter existing report/sync clients.
2. Upgrade hubs to implement `device-link/v1`, then set `optional`. Verify the
   **Linked devices** dashboard panel and remote traffic.
3. Set `required` only after every intended hub is linked. Unlinked/revoked
   hubs receive `401 device_link_required`, stop remote traffic and keep all
   workflows, templates, TCP tools and RCI data locally.

On a non-loopback deployment, use HTTPS for linking. Grant `devices.link` to
human approvers and `devices.manage` to device administrators. Revocation is
deliberately remote-only: it invalidates server credentials and signals the hub
to relink; it never deletes hub-local data.

### Inviting operators (activation methods)

Each invite chooses how the account may activate. Full design:
[`docs/invite-activation-methods.md`](docs/invite-activation-methods.md).

| Method | Users panel | Invitation email |
| --- | --- | --- |
| **Password setup link** | Checkbox *Password setup link* | One-time `/setup?token=…` (7 days, single use) |
| **Sign in with Google** | Checkbox *Sign in with Google* (only when OAuth is configured) | Login URL + *Continue with Google* (same invited email) |
| **Both** | Both checked (default when Google is on) | Both sections with distinct URLs |

- Defaults: **both** when `GET /api/auth/providers` → `{ "google": true }`; otherwise
  **password only** (Google checkbox disabled).
- **Resend** and **Copy setup link** / **Copy login URL** use the methods stored on
  the user row (resend does not re-prompt).
- API: `POST /api/auth/users` body `{ "email": "…", "role_id": "…", "activation": { "password": true, "google": false } }`
  (`activation` optional — server applies the same defaults as the UI).
- Response `invite` may include `setupUrl`, `loginUrl`, and `expiresAt` (setup token
  only when password is allowed). `invite.url` is an alias for `setupUrl` when present.

**Manual check (local file outbox or Resend)** — use one test address three times
(delete the pending user between runs, or use three addresses):

1. Start with Google env + `TARGET_MAIL_TRANSPORT=file` (see below).
2. **Users** → invite with **password only** → open the newest `.mail-outbox/*.eml`:
   setup link present, no Google sign-in section.
3. Invite **Google only** → email has login URL / Google instructions, **no**
   `/setup?token=`.
4. Invite **both** → email contains **both** sections.

Automated coverage: `test/mail-templates.test.mjs` and `test/users.test.mjs`.
Quick local smoke (file outbox, same email three times): `node scripts/verify-invite-mails.mjs`.

### Google sign-in (optional, invite-only)

When `TARGET_GOOGLE_CLIENT_ID` and `TARGET_GOOGLE_CLIENT_SECRET` are both set,
the login page shows **Sign in with Google** (`GET /api/auth/providers` reports
`{ "google": true }`). Flow:

1. Operator clicks through to Google (`GET /api/auth/google` → callback at
   `/api/auth/google/callback`).
2. The Google account **email must already exist** in `auth_users` (invited from
   **Users**). There is **no** auto-registration on callback — unknown emails
   redirect to `/login?auth_error=not_invited`.
3. Pending invites activate according to the methods chosen at invite time
   (password setup link, Google, or both). Password login remains available after
   a password is set.

Cloud Console setup (OAuth client, redirect URIs, test users while the app is in
**Testing**) is documented in
[`docs/google-oauth-console-checklist.md`](docs/google-oauth-console-checklist.md).

**Local development (Google + invitation email)** — after
[Console setup](docs/google-oauth-console-checklist.md), in **one terminal** (all
exports must exist in the same shell as `npm start`):

Download the OAuth Web client JSON from Google Cloud (once) — e.g.
`~/Descargas/client_secret_<client-id>.apps.googleusercontent.com.json`. Use the
**full path** when calling `jq`; do **not** assign `JSON=...*.json` (bash does
not expand `*` in variable assignments, so Google vars stay empty and
`/api/auth/providers` returns `"google": false`).

```bash
cd ~/Documentos/target-server

JSON="$HOME/Descargas/client_secret_YOUR_CLIENT_ID.apps.googleusercontent.com.json"
export TARGET_GOOGLE_CLIENT_ID="$(jq -r .web.client_id "$JSON")"
export TARGET_GOOGLE_CLIENT_SECRET="$(jq -r .web.client_secret "$JSON")"
export TARGET_PUBLIC_URL='http://127.0.0.1:8900'
export TARGET_SKIP_UI_STALE_CHECK=1   # optional if ui/ is newer than public/dist

# Optional — deliver invitation/reset mail (same vars as Render Environment).
# Without these, mail goes to ./.mail-outbox/*.eml; use Users → Copy link instead.
# export TARGET_SMTP_URL='smtps://resend:re_KEY@smtp.resend.com:465'
# export TARGET_MAIL_FROM='Target <onboarding@resend.dev>'
# export TARGET_MAIL_TRANSPORT='resend'

npm run build   # first time or after ui/ changes
npm start       # blocks until Ctrl+C; expect listening on http://127.0.0.1:8900
```

Verify before opening the browser (second terminal is fine):

```bash
curl -s http://127.0.0.1:8900/api/auth/providers   # → {"google":true}
curl -s http://127.0.0.1:8900/health               # → {"ok":true}
```

Startup log: `mail: file` (outbox) or `mail: resend` when SMTP/Resend is configured.

**Try the flows**

1. Admin at **http://127.0.0.1:8900/** (`admin@admin.com` / `password-target-server` on a fresh DB).
2. **Users** → pick activation checkboxes → invite the Gmail you will test →
   invitation email (or **Copy setup link** / **Copy login URL** from the panel).
3. **http://127.0.0.1:8900/login** → **Continue with Google** (only if step above returned `"google": true`).
4. Pending invite: use only the paths allowed for that invite (setup link and/or Google).
5. Uninvited Google account → `/login?auth_error=not_invited`.

While the OAuth consent screen is in **Testing**, each Google account must be
listed as a **test user** in Google Cloud Console.

### Deployment

On any non-loopback `HOST`, the server **refuses to start** without:

- `TARGET_PUBLIC_URL` (links must not come from the bind address or Host header)
- a real mail transport (`TARGET_SMTP_URL`, unless `TARGET_ALLOW_FILE_MAIL=1`)
- `admin@admin.com` must not still use the published default password (set `TARGET_SEED_ADMIN_PASSWORD` before first boot; later changes are not overwritten)

It also refuses `TARGET_AUTH_DISABLED=1` on a public bind. Set
`TARGET_INGEST_TOKEN` before exposing the port.

#### Render

The repo includes [`render.yaml`](render.yaml) (Blueprint). To deploy:

1. Push this repo to GitHub (branch `main`).
2. In the [Render Dashboard](https://dashboard.render.com) → **Blueprints** → **New Blueprint Instance**, select `EnmaSuamkf/target-server`.
3. When prompted, set the secret env vars (`sync: false` in the Blueprint):
   - `TARGET_SMTP_URL` — e.g. `smtps://resend:re_KEY@smtp.resend.com:465` (Resend API key is read from this URL on Render; SMTP ports are blocked on the free plan, so the server uses Resend's HTTPS API instead)
   - `TARGET_SEED_ADMIN_PASSWORD` — non-default password for `admin@admin.com` (used only on first boot of an empty database)
   - `TARGET_AUTH_SECRET` — optional; generated on first boot if omitted
   - `TARGET_INGEST_TOKEN` — optional; protects `POST /ingest`
   - `TARGET_SECRETS_KEY` — required only to use the OpenTelemetry export: 64 hex characters from `openssl rand -hex 32`, set as a secret (`sync: false`), never in the repo. Losing it makes stored export headers unreadable. See [`docs/otel-export.md`](docs/otel-export.md).
   - `TARGET_GOOGLE_CLIENT_ID` / `TARGET_GOOGLE_CLIENT_SECRET` — optional; enable Google sign-in (set in Environment; see checklist doc)
   - `TARGET_SUPERUSER_EMAIL` — optional; your mailbox. Boot emails a one-time Superuser setup link via Resend (no `.eml`, no seeded password). See [`docs/multi-org.md`](docs/multi-org.md#superuser-bootstrap-local-vs-render).
4. Deploy. The public URL is **https://targetworkflows.com** (custom domain; `TARGET_PUBLIC_URL` in the Blueprint). The Render hostname `https://target-server-okjn.onrender.com` remains as a fallback.
5. **Customer tenants** — two shapes:
   - **Dedicated Web Service** per customer (subdomains such as `edreams.targetworkflows.com`): [`docs/tenant-provisioning.md`](docs/tenant-provisioning.md).
   - **Shared server, many orgs:** set `TARGET_SUPERUSER_EMAIL`, complete the emailed `/setup` link, then **Create organization**. Do **not** set `TARGET_MULTI_ORG=1` until hubs are linked (`TARGET_DEVICE_LINKING_MODE=required` is then mandatory and unlinked ingest/sync is rejected). Full checklist: [`docs/multi-org.md`](docs/multi-org.md#superuser-bootstrap-local-vs-render).

Build: `npm ci && npm --prefix ui ci && npm run build`. Start: `node server.mjs`.
Health check: `GET /health`. SQLite lives at `TARGET_SERVER_DB` (ephemeral on the free plan unless you add a persistent disk).

## Point a Target instance at it

In the target repo's `.env`:

```
TARGET_REPORT_URL=http://127.0.0.1:8900/ingest
TARGET_REPORT_TOKEN=whatever          # must match TARGET_INGEST_TOKEN if you set one
TARGET_REPORT_ENABLED=true
```

Start the hub and use it — batches appear on the dashboard within a few seconds.

## Remote sync

Hybrid push/pull protocol: a central **target-server** plans workflows and
enqueues **commands**; each **Target hub** on a user machine registers,
polls, applies commands locally, acks results, and pushes **events** back.
Full wire contract: [`docs/remote-sync.md`](docs/remote-sync.md).

```
┌──────────────┐   register / heartbeat / events (push)   ┌──────────────┐
│  Target hub  │ ◄────────── commands (pull) + ack ───────► │ target-server│
│  (client)    │                                            │  :8900       │
└──────────────┘                                            └──────────────┘
```

### Environment variables

**Server** (optional overrides — defaults work for local dev):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8900` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address |
| `TARGET_SERVER_DB` | `./target-server.db` | SQLite file (clients, commands, events) |
| `TARGET_LANDING` | on only for `targetworkflows.com` | `1` turns the [public page](#the-public-page-and-the-access-form) on at `/`, `0` turns it off. Without it, the page is on only when the public URL is on `targetworkflows.com` |
| `CONTACT_TO_EMAIL` | _(empty)_ | Where the access requests of the public page are mailed, with the visitor's address as Reply-To. Without it they go to `TARGET_SUPERUSER_EMAIL`; without either, the form answers 503 |

**Target hub client** — add to `~/.target/.env` on the machine that runs
workflows (also readable from the repo-root `.env` when the hub starts):

| Variable | Required | Meaning |
| --- | --- | --- |
| `TARGET_SYNC_URL` | yes | Server base URL, e.g. `http://127.0.0.1:8900` (no trailing slash) |
| `TARGET_SYNC_ENABLED` | no | `true` by default when URL is set; set `false` to disable |
| `TARGET_SYNC_TOKEN` | no | Bearer client token; **omit** on first run — the hub registers and persists one |
| `TARGET_SYNC_INTERVAL_MS` | no | Poll cadence (default `30000`) |

Activity reporting (`TARGET_REPORT_*`) and remote sync are independent — you
can enable either or both.

### Step-by-step setup (local)

**1. Start target-server**

```bash
cd target-server
npm ci && npm run ui:install    # first time only
npm start                       # listens on http://127.0.0.1:8900
```

Sign in at **http://127.0.0.1:8900/** as `admin@admin.com` /
`password-target-server` (fresh DB).

**2. Configure the Target hub client**

In the [target](https://github.com/EnmaSuamkf/target) repo (or any machine
with a hub):

```bash
mkdir -p ~/.target
cat >> ~/.target/.env <<'EOF'
TARGET_SYNC_URL=http://127.0.0.1:8900
TARGET_SYNC_ENABLED=true
EOF
```

**3. Start the hub**

```bash
cd target
npm run target:install   # first time only
npm start                # hub on :8893; sync agent polls every ~30s
```

On the first sync tick the hub **registers** (`POST /api/sync/register`) and
stores `client_id` + token under `~/.target/`. Watch the hub log for
`remote sync registered as client …` and `remote sync enabled → …`.

**4. Create a remote workflow from the dashboard**

1. Open **http://127.0.0.1:8900/** → **Sync clients** panel — your machine
   should appear (`idle` / `busy`, last seen).
2. **Remote workflows** panel → pick the client → enter a name → **Create**.
   This enqueues `workflow.create`.
3. Within ~30s the hub applies it; the workflow shows `origin=remote` locally
   (`http://127.0.0.1:8893/`).
4. Select the remote workflow → **Add step** (repeat for each step) → **Start**
   when ready. Commands are sequenced; the client acks each with `local_id`.

**5. Verify**

| Where | What to check |
| --- | --- |
| Hub UI (`:8893`) | Workflow exists, `origin=remote`, steps present, status moves to `running` after Start |
| Server **Sync clients** | Client `last_seen_at` updates; availability `idle`/`busy` |
| Server **Remote workflows** | Row gets `local_id` after create ack |
| Server **Sync events** | `workflow.created`, `command.ack`, `workflow.status_changed` events |

### Manual smoke test checklist

Use this after changing sync code on either side:

- [ ] **Server up** — `curl http://127.0.0.1:8900/health` → `{"ok":true}`
- [ ] **Hub sync enabled** — hub log shows `remote sync enabled → http://127.0.0.1:8900`
- [ ] **Client registered** — Sync clients panel lists your machine; `~/.target/` has sync token in settings
- [ ] **Create remote workflow** — dashboard form succeeds; hub log shows `sync applied workflow.create`
- [ ] **Local materialization** — hub shows workflow with **Remote** badge (`origin=remote`)
- [ ] **Add 2 steps** — hub workflow detail lists both steps; server acks each command
- [ ] **Start** — hub workflow status → `running`; server Sync events shows lifecycle events
- [ ] **Heartbeat** — client row updates `last_seen_at` without manual refresh (poll ~4s on dashboard)

Automated equivalent (no manual steps, dynamic port):

```bash
cd target-server && node --test test/sync-e2e-smoke.test.mjs
```

### Sync tests

```bash
npm test              # full suite (ingest, auth, sync, …)
npm run test:sync     # remote-sync tests only
```

| File | What it exercises |
| --- | --- |
| `sync.test.mjs` | HTTP flow: register → heartbeat → enqueue → poll → ack → events |
| `sync-db.test.mjs` | SQLite storage layer (clients, commands, sequencing) |
| `sync-api.test.mjs` | Client-facing `/api/sync/*` routes |
| `sync-operator.test.mjs` | Dashboard operator routes |
| `sync-e2e-smoke.test.mjs` | Full stack: operator creates workflow + 2 steps + start, hub sync agent applies |

Tests use throwaway SQLite files and isolated `TARGET_HOME` — no manual setup
required. The Target hub repo also ships `hub/sync.test.ts` (mock server) and
`hub/sync-executor.test.ts` (command executor unit tests); run
`npm run test:sync` from the target repo root.

## API

All `GET /api/*` routes below require a session unless noted.

- `GET /api/auth/providers` — `{ google: boolean }` (whether Google OAuth is configured)
- `GET /api/auth/google` — start Google OAuth (redirect)
- `GET /api/auth/google/callback` — OAuth callback (invite-only; sets session cookie)
- `POST /api/auth/login` — sign in (`admin@admin.com` on a fresh DB)
- `POST /api/auth/logout` — sign out
- `GET /api/auth/me` — `{ user, catalog }` for the current operator (`user.permissions` is the granted ID list; `catalog.groups` is the closed vocabulary)
- `POST /api/auth/forgot-password` — email a reset link (always 202; anonymous login/forgot flow, no URL in response)
- `POST /api/auth/password-reset` — authenticated dashboard **Change password**: body `{ "deliver": "email" | "link" }` (email sends mail; `link` returns `reset.resetUrl` for copy)
- `POST /api/auth/setup` — complete an invitation (`/setup?token=…`)
- `POST /api/auth/reset-password` — set password from recovery link
- `GET/POST /api/auth/users`, `PATCH/DELETE /api/auth/users/:id` — list, invite with `role_id`, reassign role, or delete human accounts
- `POST /api/auth/users/:id/invite` — resend invitation (uses stored activation methods; `invite.setupUrl` / `invite.loginUrl` in response)
- `GET/POST /api/auth/roles`, `PATCH/DELETE /api/auth/roles/:id` — list and manage dynamic roles (requires `users.manage`)

- `POST /ingest` — receive a batch (optional ingest token or linked-device credential; not session auth).
  Returns `{ accepted: [id...], rejected: [{id,reason,detail}] }` (`reason` is `schema` or
  `workflow_owner_mismatch`). Idempotent: re-sending the same event ids inserts nothing new but still
  acks them. Token/open ingest of an `instance_id` already owned by a linked hub is
  `403 { "error": "instance_owned_by_device" }`. Workflow ownership rules:
  [`docs/device-linking-v1.md`](docs/device-linking-v1.md).
  The events may also come encoded: `"events_encoding": "gzip+base64"` plus
  `"events_encoded": "<base64 of gzip(JSON events[])>"` instead of `events`. The server
  advertises it as `server_capabilities.ingest_encodings` (sync register/heartbeat), and hubs
  that see it always encode. Reason: the edge in front of the server (Render/Cloudflare WAF)
  answers `403` with an HTML "Blocked" page to plain bodies whose agent transcripts contain
  shell commands such as `` `curl -s `` — before the request reaches this process. A bad
  encoding is `400 { "error": "unsupported_events_encoding" | "invalid_events_encoded" |
  "events_encoded_too_large" | "events_and_events_encoded_both_set" }`
  (decoded size is capped at 64 MiB). See `ingest-encoding.mjs`.
- `GET /api/stats?from=&to=&user=&instance=&workflow=&kind=&agent=&sandbox=` — totals,
  events-by-kind, versions, usage sums, plus `agents`/`sandboxes` (the distinct values ever
  reported, unfiltered, for the filter dropdowns). All filters optional; `from`/`to` are ISO
  bounds on `received_at`, `user` is the instance's display name.
- `GET /api/instances` — the reporting fleet.
- `GET /api/users` — distinct reporting users (instance display names) with event counts.
- `GET /api/events?limit=&kind=&instance=&workflow=&user=&agent=&sandbox=&from=&to=` — recent events.
  `agent` (runner: `claude`, `free-code`, `cursor`, `copilot`, `codex`) and `sandbox` (`host`|`docker`) match the workflows
  that reported those values in `workflow.created`/`workflow.updated`; instance-level events
  (heartbeats) belong to no workflow and drop out while either filter is on.
- `GET /api/workflows?limit=&offset=&user=&instance=&agent=&sandbox=&from=&to=` — one aggregate row per workflow: name
  (latest `workflow.created`/`workflow.updated`, falling back to the 8-char id prefix), `agent`,
  `sandbox` and `image` (latest event carrying each), user, derived `status`
  (newest signal wins: an unsettled `step.started` newer than the last `workflow.status_changed`
  reads `running`; a pending `step.added` newer than a terminal status reads `draft`, mirroring
  the hub reopening the workflow), step counts (`stepsAdded`/`stepsStarted`/`stepsDone`/`stepsFailed`)
  plus `stepsTotal` (plan size: the max of the counts and the largest `order_index` + 1, so steps
  created before `step.added` existed — or whose lifecycle events were lost to a restart — still
  count), token sums and first/last activity. The step list itself is reconstructed from
  `step.added` events (the plan) plus the `step.started`/`step.done`/`step.failed`/`step.judged`
  lifecycle events.

  **The list is always paged** — a fleet reporting thousands of workflows must not be able to
  render as one endless page. The response is `{ workflows, total, limit, offset }`, where `total`
  is the unpaged match count the pager reads its "of N" from. `limit` defaults to 25 and is
  clamped to 1–200, so omitting it (or asking for 10000) still returns one page. Rows are ordered
  newest activity first, tie-broken by `workflowId`, which makes the order total: paging straight
  through visits every workflow exactly once even when a whole ingest flush shares a timestamp.
- `GET /api/workflows/names?user=&instance=&agent=&sandbox=&from=&to=` — every matching workflow as
  `{ workflowId, name }` only (capped at 1000). This is what the filter bar's workflow dropdown
  reads, so paging the list above can never hide a workflow from it; it skips the per-row fold and
  stays cheap.
- `GET /api/workflows/:id` — the workflow summary above plus `steps[]` (per-step status,
  duration, retries, sorted by `orderIndex`) and its 50 most recent events.
  404 when the id never reported.
- `GET /api/targets?status=` — the Targets the hubs reported, read only: milestones, progress, workflows,
  tokens and cost. `GET /api/targets/:id` adds the goal, each milestone's workflows, the planner, the
  releases and the planner log. See [`docs/targets.md`](docs/targets.md).
- `GET /health` — liveness.

The dashboard exposes the same filters (date range incl. a custom from/to, user, instance,
workflow, event kind) in its filter bar; every panel answers the filtered query. A
"Workflows" panel lists the aggregate rows above and expands into a per-workflow step
canvas (status dots down a vertical rail) with that workflow's recent events.

### The `workflow.plan` snapshot and retry waits

A Target hub sends a `workflow.plan` event with the workflow's steps. The server reads the newest
one for the step list and the canvas, and `GET /api/workflows/:id` returns those steps. A step may
carry one optional field, `retry_at`:

- `retry_at` is the time (ISO-8601, UTC) of the step's next attempt. A hub sends it while a failed
  step waits to retry. Older hubs never send it, and it is `null` in the API when absent.
- A `pending` step with a `retry_at` is in a **retry wait**. The server shows it as `retrying`:
  in the step list as `retry in 45s` (or `retry due` once the time has passed), and on the
  canvas as `retrying · 45s` (or `retrying · due`). The countdown is computed in the browser from
  `retry_at` and the local clock; the snapshot carries no remaining time.
- The status stays `pending`. `retry_at` is the only signal of the wait, so a retry wait is never
  shown as `running` or `waiting`.
- `retry_at` is read only for a `pending` step. Any other status ignores it, and the API still
  returns the value as `retryAt` on that step.
- A snapshot without `retry_at` renders exactly as before: a plain `pending` step, and no retry
  state.

## Storage

`node:sqlite` with two tables: `instances` (identity + version + last seen) and
`events` (one row per activity event; `id` is the PRIMARY KEY, which is what makes
ingest idempotent). See `db.mjs`.

## Observability (OpenTelemetry export)

Each organization can export workflow traces and metrics (tokens, cost, step duration, retries, outcomes) to Grafana, Langfuse, Datadog or any OTLP backend. Overview, destination guides, a local Grafana stack and a ready-made dashboard: [`docs/observability/README.md`](docs/observability/README.md).

## Test

```bash
npm test
```

Boots the server on an ephemeral port and exercises ingest, idempotency,
validation and the dashboard API.

## Dashboard

`ui/` is a **React 19 + TypeScript + Vite** single-page app, laid out like the
target repo's `hub/ui`:

```
ui/
  index.html  vite.config.ts  tsconfig.json  package.json
  src/
    main.tsx  App.tsx              # shell: top bar, KPIs, panels
    api/types.ts                   # the shapes server.mjs returns
    api/kinds.ts                   # event kind → label + tooltip + badge tone
    hooks/useApi.ts                # GET + poll, keeps data across refreshes
    lib/format.ts                  # timeAgo / compactTokens / durations
    lib/eventSummary.ts            # event payload → headline + facts (prose, not JSON)
    components/                    # FilterBar, WorkflowsTable, StepCanvas,
                                   # WorkflowDetail, EventFeed, EventPayload,
                                   # Badges, Bars…
    styles/global.css
```

`npm run build` type-checks (`tsc --noEmit`, strict) and emits the bundle to
`public/dist/`, which `server.mjs` serves as static files. The build output is
gitignored — clone, `npm run ui:install && npm run build`, and you have it.

The **Agent Resources** tab holds workflow templates, TCP packs and RCI resource sets
stored on this server. Agent Resources items stay on the server and are not pushed to hubs.

### Scheduled series

Remote workflows can run on a schedule (`docs/remote-sync.md` has the API and
protocol). A schedule is a **series**: every run is its own workflow, cloned by
the hub from the armed instance when the previous run fires.

- **Schedule editor** (`ScheduleEditor`): in the *New remote workflow* dialog
  ("When it runs") and in a workflow's **Schedule** section (save / cancel).
  Choose once, daily or weekly, a time zone (defaults to the browser's) and
  whether each run gets a reference to the previous one. A preview lists the
  next three runs, computed in the browser with `Intl` using the same rules as the
  hub (`ui/src/lib/schedule.ts`). It needs `client.workflows.execute` **and**
  `client.workflows.manage`, a client that advertises `workflow.set_schedule`, and
  a workflow that is not running; otherwise it is disabled with the reason.
- **Badges**: "Scheduled · next …" on the armed instance, "Run of <series>" on
  the rest, "Archived" on archived workflows.
- **Filters** (remote workflows list and the activity table): All (hides
  archived), Scheduled, Scheduled runs, Archived.
- **Series view**: each series with its instances (status, created by, scheduled
  for), missed/skipped notices and a banner when the series is broken.

The app polls the JSON API every 4s and shows KPIs, the workflow table (with a
per-workflow step canvas), the instance fleet, event/version breakdowns and a
live event feed.

Event payloads are rendered as prose, not JSON: each event gets a headline
sentence ("Step 2 finished in 17s", "in 18.6k · out 83 · 1.9% of 1.0M context"),
the free text it carries (a step description, an acceptance criterion, an error
message), its remaining fields as labelled facts, and — for `workflow.plan` —
its steps as a list you can open. The raw JSON stays one click away under "Raw
payload", so nothing the summary leaves out is lost. `lib/eventSummary.ts` owns
that mapping; kinds it has never seen still get every scalar labelled.

## Contributing

Everyone may try target-server and contribute, with code or without it. The
commands for the checks before a pull request, the rules for what must never be
published, and the pull request conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

target-server is released under the [MIT License](LICENSE).

The fonts of the public page keep their own license: Bricolage Grotesque, IBM Plex
Sans and IBM Plex Mono, under the SIL Open Font License 1.1. Their woff2 files and
the license texts (`OFL-*.txt`) are in [`landing/assets/fonts/`](landing/assets/fonts/).
