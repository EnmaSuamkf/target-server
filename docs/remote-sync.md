# Remote Sync contract

**Implemented version:** `sync/v2` for remote resources; existing workflow
sync remains compatible with clients that only implement the original workflow
commands.

The server exposes every sync route under `/api/sync`. There are two distinct
authentication mechanisms:

| Caller | Credential | Routes |
| --- | --- | --- |
| Dashboard operator | Signed-in session cookie or JWT Bearer token | Operator routes described below |
| Target client | `Authorization: Bearer <client_token>` or `Target-Device v1` | `/api/sync/heartbeat`, `/commands`, `/events`, `/api/sync/catalog` |

`POST /api/sync/register` is the first-contact exception: it creates a
`client_id` and returns the client token. It is not an operator route.

Register and heartbeat also include an `owner` object for hub UI configuration.
This is display-only: it does not authorize dashboard APIs and is not stored
on `client_token`. Device scopes (`ingest:write`, `sync:write`) stay on the
device record and are never copied into `owner.permissions`.

A linked device (owner known from device-link) receives the owner's current
DB-role grants plus the same grouped catalogue as `/api/auth/me`. A legacy
unlinked client receives `owner: null`; the server does not invent a user.

On a multi-org server (`TARGET_MULTI_ORG=1`), every sync route is scoped to
the **device’s organization** (the org of the human who approved the link).
Operator JWT sessions see only clients, commands, remote workflows and catalog
in their own org. See [`docs/multi-org.md`](multi-org.md).

```json
{
  "client_id": "client-id",
  "client_token": "sync_…",
  "created_at": "2026-09-21T21:00:00.000Z",
  "owner": null,
  "server_capabilities": { "events": ["client.heartbeat", "command.ack", "…"] }
}
```

Linked register / heartbeat:

```json
{
  "ok": true,
  "server_time": "2026-09-21T21:00:05.000Z",
  "owner": {
    "id": "user-id",
    "permissions": ["client.read", "client.workflows.create"],
    "catalog": {
      "groups": [
        {
          "id": "client.remote",
          "scope": "client",
          "label": "Clients",
          "description": "View connected Target hubs and their client state",
          "permissions": [
            {
              "id": "client.read",
              "label": "View clients",
              "description": "View connected clients and their state"
            }
          ]
        }
      ]
    },
    "granted": { "groups": [] }
  },
  "server_capabilities": { "events": ["client.heartbeat", "command.ack", "…"] }
}
```

`owner.permissions` is resolved with `getAuthUserPermissions` from the current
role. `owner.catalog` is `getPermissionCatalog()`. `owner.granted` is the same
groups filtered to those ids. A role change is visible on the next heartbeat
without re-register or a new device secret. Clients that ignore unknown fields
keep working.

### `server_capabilities.events`

Register and heartbeat also return `server_capabilities.events`: the full list
of event types this server accepts on `POST /api/sync/events` (`EVENT_TYPES` in
`blueprint.mjs`). The hub must only emit types in this list. One unknown type
makes the whole batch fail with `400`, and since the hub retries that batch,
all event sync for the client stalls. Older servers omit the field.

Schedule series and archive events (D20) are stored in `sync_events` with their
payload unchanged and mirrored as below. Their payloads are permissive objects
at the batch level (unknown keys kept), so a malformed one never fails the
whole batch:

| Type | Handling | Payload |
| --- | --- | --- |
| `schedule.instance_created` | validated per event, then creates the instance (see below) | `series_id`, `previous_remote_id`, `name`, `scheduled_for`, `schedule`, `agent`, `sandbox`, `conversation_context`, `steps[]`, `tcp_selections`, `resource_selections` |
| `workflow.schedule_changed` | instance `schedule_state` / `next_run_at`; series `broken` / back to `active` / `cancelled` (a server cancel is never revived) | `series_id`, `state`, `next_run_at` |
| `schedule.run_missed` | stored as a series notice (listed on `GET /api/sync/schedule-series`) | `series_id`, `occurrences[]` |
| `schedule.run_skipped` | stored as a series notice | `series_id`, `reason`, `occurrence` (optional) |
| `workflow.archived` | sets `archived_at` (payload value, else receive time) | `archived_at` (optional); the workflow goes in the event `remote_id` |
| `workflow.unarchived` | clears `archived_at` | none required; the workflow goes in the event `remote_id` |

`schedule.instance_created` is judged per event before it is stored; its
rules and rejection reasons are in [Scheduled series](#scheduled-series).

The `foreign_remote_id` check below still applies: one of these events whose
`remote_id` belongs to another client is rejected.

## Client protocol

1. `POST /api/sync/register` with an optional `name` and `capabilities`.
2. Persist the returned `client_token` (legacy) or keep using the device
   credential (linked). Read `owner` for hub UI only.
3. Send `POST /api/sync/heartbeat` with `status: "idle" | "busy"` and updated
   capabilities whenever they change. Use the latest `owner` if present.
4. Poll `GET /api/sync/commands` with the client token, apply each command
   exactly once by `command.id`, then acknowledge it through
   `POST /api/sync/commands/:commandId/ack`.
5. Push events to `POST /api/sync/events`. Event `id` is per-client
   idempotency key: re-sending an already accepted id returns it in
   `duplicates` and does not apply the mirror again. The response is
   `{ accepted, rejected, duplicates }`. An event whose `remote_id` belongs
   to another client, or a `command.ack` for another client's command or for
   a command on another client's workflow, is neither
   stored nor mirrored and comes back in `rejected` as
   `{ "id": "…", "reason": "foreign_remote_id" }`. Unknown `remote_id`s are
   still accepted. With `TARGET_MULTI_ORG=1` another org's remote workflows
   live in a different DB file, so their ids are simply unknown to the caller.

Commands are queued per `remote_id`. Resource commands use an internal
per-client/per-domain channel, so changes in one resource domain remain
ordered without blocking workflow commands.

## Resource capabilities

Remote templates, TCP tools and RCI resource sets require `sync/v2` capability
negotiation. A compatible client advertises all of:

```json
{
  "capabilities": {
    "resources": {
      "version": 2,
      "templates": true,
      "tcp_tools": true,
      "resource_sets": true,
      "pipelines": true
    },
    "commands": [
      "template.upsert",
      "template.delete",
      "tcp-tool.upsert",
      "tcp-tool.delete",
      "resource-set.upsert",
      "resource-set.delete"
    ]
  }
}
```

Each operation requires its domain flag and exact command name. An older client
or partial implementation receives:

```json
{
  "error": "capability_unsupported",
  "detail": "Client does not support sync/v2 template.upsert",
  "required": {
    "resources_version": 2,
    "domain": "templates",
    "command": "template.upsert"
  }
}
```

with HTTP `409`. The server validates this before changing its mirror or
enqueuing a command.

## Step kinds capability

A hub says which kinds of step it runs in `capabilities.step_kinds`, on register
and on every heartbeat that carries capabilities:

```json
{ "capabilities": { "step_kinds": ["task", "command", "standalone"] } }
```

A hub from before standalone steps does not send it. Such a hub would run a
[standalone step](#standalone-steps) as an agent step of the main conversation, so
the server never sends it one. The request answers `409` and nothing is enqueued,
stored or mirrored:

```json
{
  "error": "capability_unsupported",
  "detail": "Client does not support standalone steps",
  "required": { "step_kinds": ["standalone"], "command": "step.add" }
}
```

This covers every way a standalone step can reach a hub:

- one step: `step.add`, and a `step.edit` that names the kind, gives one of the
  settings (the effort included), or addresses a step that is already standalone;
- a create: `steps` on `POST /api/sync/remote-workflows`, and
  `workflow.create_with_steps`;
- a template: `template_id` on a create, `steps/from-template`,
  `workflow.apply_template`, and a template sent as a resource (one or a bundle).

Heartbeat capabilities without `step_kinds` (a hub that went back to an older
version) withdraw what the hub said before. `GET /api/sync/clients` returns
`capabilities.step_kinds`, `[]` for a hub that sends none.

## Resource mirror and payload

The server stores a separate mirror for each `(client_id, domain, resource_id)`
in SQLite table `remote_resources`. Domains in storage are `templates`,
`tcp_tools`, and `resource_sets`. Pipelines are not mirrored there: they have
their own `pipelines` table (see [`pipelines.md`](pipelines.md)).

The resource payload is deliberately schema-forward-compatible:

```json
{
  "resource": {
    "id": "stable-hub-resource-id",
    "name": "Human-readable name",
    "data": { "hub_specific": "object payload" }
  }
}
```

`id`, `name`, and object-valued `data` are validated. The server preserves
`data` as JSON instead of pretending resource details are globally uniform
across Target hub versions.

## Operator resource API

All resource paths are scoped to one client; resources are never global.
These routes are API-only: the dashboard's Remote control tab no longer has a
per-client resources panel.

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/api/sync/clients/:clientId/templates` | `client.read` |
| POST | `/api/sync/clients/:clientId/templates` | `client.templates.create` |
| PATCH | `/api/sync/clients/:clientId/templates/:resourceId` | `client.templates.edit` |
| DELETE | `/api/sync/clients/:clientId/templates/:resourceId` | `client.templates.delete` |
| GET | `/api/sync/clients/:clientId/templates/export` | `client.templates.export` |
| POST | `/api/sync/clients/:clientId/templates/import` | `client.templates.import` |
| GET | `/api/sync/clients/:clientId/tcp-tools` | `client.read` |
| POST | `/api/sync/clients/:clientId/tcp-tools` | `client.tcp-tools.create` |
| PATCH | `/api/sync/clients/:clientId/tcp-tools/:resourceId` | `client.tcp-tools.edit` |
| DELETE | `/api/sync/clients/:clientId/tcp-tools/:resourceId` | `client.tcp-tools.delete` |
| GET | `/api/sync/clients/:clientId/tcp-tools/export` | `client.tcp-tools.export` |
| POST | `/api/sync/clients/:clientId/tcp-tools/import` | `client.tcp-tools.import` |
| GET | `/api/sync/clients/:clientId/resource-sets` | `client.read` |
| POST | `/api/sync/clients/:clientId/resource-sets` | `client.rci.create` |
| PATCH | `/api/sync/clients/:clientId/resource-sets/:resourceId` | `client.rci.edit` |
| DELETE | `/api/sync/clients/:clientId/resource-sets/:resourceId` | `client.rci.delete` |
| GET | `/api/sync/clients/:clientId/resource-sets/export` | `client.rci.export` |
| POST | `/api/sync/clients/:clientId/resource-sets/import` | `client.rci.import` |

`POST` and `PATCH` use the resource payload above. For `PATCH`, the
`resource.id` must equal `:resourceId`. `DELETE` needs no request body.

`GET .../export` returns a downloadable bundle
`{ contract_version, domain, resources: [{ id, name, data }] }` (no secrets)
with `content-disposition: attachment`. `POST .../import` accepts that shape
(or `{ resources }`) and queues one upsert per resource; pass `Idempotency-Key`
to retry the same bundle. Import uses the same sync/v2 capability check as
create. Retired `remote.templates.manage` / `remote.tcp-tools.manage` /
`remote.rci.manage` IDs are not accepted.

The list response is:

```json
{
  "contract_version": "sync/v2",
  "resources": [{
    "clientId": "client-id",
    "domain": "templates",
    "id": "template-id",
    "name": "Audit",
    "data": {},
    "revision": 3,
    "updatedAt": "2026-09-19T18:00:00.000Z"
  }]
}
```

### Idempotent operator mutations

Pass `Idempotency-Key` when retrying a create, update, or deletion. The same
key for the same client/domain returns the original queued command with
`{ "idempotent": true }`; it does not enqueue a second command.

Successful mutations return a command such as:

```json
{
  "command": {
    "id": "resource_…",
    "type": "template.upsert",
    "remote_id": "resources:client-id:templates",
    "sequence": 1,
    "payload": { "resource": { "id": "template-id", "name": "Audit", "data": {} } },
    "status": "pending",
    "created_at": "2026-09-19T18:00:00.000Z"
  },
  "idempotent": false
}
```

## Resource commands and events

| Server command | Client event after application |
| --- | --- |
| `template.upsert` / `template.delete` | `template.upserted` / `template.deleted` |
| `tcp-tool.upsert` / `tcp-tool.delete` | `tcp-tool.upserted` / `tcp-tool.deleted` |
| `resource-set.upsert` / `resource-set.delete` | `resource-set.upserted` / `resource-set.deleted` |

Upsert command and event payloads use `{ resource }`. Delete payloads use
`{ "resource_id": "…" }`. Client events are sent in the normal envelope:

```json
{
  "events": [{
    "id": "client-unique-event-id",
    "type": "template.upserted",
    "payload": {
      "resource": { "id": "template-id", "name": "Audit", "data": {} }
    }
  }]
}
```

The server accepts an event id once, then updates the mirror. Duplicates are
reported but do not increment the mirrored resource revision.

## Workflow operator API

Workflow controls remain under:

- `GET /api/sync/clients` (`client.read`)
- `GET /api/sync/events` (`client.read`)
- `GET /api/sync/remote-workflows` and `/:remoteId` (`client.read`)
- `POST /api/sync/remote-workflows` (`client.workflows.create`)
- enqueue `step.add` / `step.edit` (`client.workflows.steps.add` / `.steps.edit`)
- delete, set context, run-selection, pause, TCP/RCI selection and leftover
  plan mutations (`client.workflows.manage`)
- start/resume/restart and step run/abort/continue (`client.workflows.execute`)
- recheck a quota wait now (`client.workflows.execute`, see [Quota recheck](#quota-recheck))
- schedule a remote workflow (`client.workflows.execute` and
  `client.workflows.manage`, see [Scheduled series](#scheduled-series))

`GET` list and detail include `tcp_selections` and `resource_selections` on
each remote workflow. They also include `agent`: the agent the workflow runs
with as its hub reports it, or the one it was created with while its hub has
reported none (see "What the hub reports through `POST /ingest`" below).

Clients report supported workflow commands through `capabilities.commands`.
Resource support is additional; it does not imply workflow support.

### Server catalog templates on remote workflows

`POST /api/sync/remote-workflows` accepts optional `template_id` (a server
catalog template, not a per-client remote resource). That also requires
`templates.read`. The server expands the template itself: `workflow.create`,
optional `workflow.set_context`, then one `step.add` per template step with a
unique `step_key` (`step-N`). It does **not** send `workflow.apply_template`.

`step.add` may include `notes`: `{ id?, content, theme? }` where `theme` is
`warning` | `success` | `neutral`. The hub copies those onto the local step.

### Failure recovery fields

Failure recovery (the hub's `docs/failure-recovery.md`) travels on the steps,
never on the workflow command:

- `step.add`, `step.edit` and each step of `workflow.create_with_steps` accept
  `recover_on_failure` (boolean) and `max_recoveries` (integer ≥ 0). Anything
  else is `400`. A `step.edit` that omits them does not send them, so the hub
  keeps the step's stored values (the server's mirrored plan keeps them too).
- `POST /api/sync/remote-workflows` accepts optional `steps`, each one
  `{ description, acceptance_criteria?, manual_review?, use_subagent?,
  max_retries?, retry_interval_seconds?, recover_on_failure?, max_recoveries? }`,
  and a [standalone step](#standalone-steps)'s `kind` and settings.
  Each one is queued as a `step.add` after the template's steps. The two
  recovery fields are sent only when given.
- `recovery_model` (string or null) on the same create rides on
  `workflow.create` only when given. The hub refuses a model its runner has not
  enabled.
- `recovery_effort` (a level of the workflow's agent, or null) on the same create
  rides on `workflow.create` only when given. A level the agent does not have is
  `400`. See [Efforts](#efforts).
- A server template step's `recoverOnFailure` / `maxRecoveries` become
  `recover_on_failure` / `max_recoveries` on its `step.add`. A template stored
  before them sends the defaults: `false` / `1`.
- Remote steps (`GET /api/sync/remote-workflows/:id`) return
  `recover_on_failure` and `max_recoveries`, including the steps of a
  hub-cloned `schedule.instance_created` snapshot. An older hub's snapshot
  reads `false` / `1`.

To append later:

| Method | Path | Permission |
| --- | --- | --- |
| POST | `/api/sync/remote-workflows/:id/steps/from-template` | `client.workflows.steps.add` and `templates.read` |

Body: `{ "template_id": "…" }`. Every template step is appended with a new
`step_key`. Template TCP/RCI selections are merged into the workflow
(union by id; `null` tool/resource names mean “all” and win).

Unknown `template_id` is `404 { "error": "unknown_template" }`.

### Standalone steps

A standalone step (the hub's `docs/standalone-steps.md`) runs outside its
workflow's conversation, in a session of its own. It is a step of kind
`standalone` with four settings and an [effort](#efforts), each a string or
`null`. `null` means inherited
from the workflow:

| On the wire | In templates | Values |
| --- | --- | --- |
| `standalone_runner` | `standaloneRunner` | `claude`, `free-code`, `cursor`, `copilot` |
| `standalone_model` | `standaloneModel` | any model of that agent |
| `standalone_permission_mode` | `standalonePermissionMode` | `readOnly`, `acceptEdits`, `auto`, `manual`, `dontAsk`, `plan`, `bypassPermissions` |
| `standalone_sandbox` | `standaloneSandbox` | `host`, `docker` |
| `standalone_effort` | `standaloneEffort` | a level of the step's agent, see [Efforts](#efforts) |

Only a hub that [advertises the kind](#step-kinds-capability) is sent one.

- `step.add`, each step of `workflow.create_with_steps`, and each of the `steps`
  of `POST /api/sync/remote-workflows` accept `kind: "standalone"` and the four
  settings and the effort. One that is left out is inherited.
- A `step.edit` that omits a setting does not send it, so the hub keeps the step's
  stored value (the server's mirrored plan keeps it too). An explicit `null` makes
  it inherited.
- The kind changes only when the `step.edit` names one. To make a standalone step
  an agent step, send `kind: "task"` and leave the settings out. A non-null
  setting on a step of any other kind is `400`, like a value that is not in the
  table and a kind this server does not know.
- `use_subagent` is always `false` on a standalone step, whatever the caller sends.
- The hub has the last word. It refuses a step that asks for more privileges than
  its workflow has, and any edit of a step that already has more. The command then
  ends as `failed`, and the hub's message is in the `error.message` of its
  `command.ack` event (`GET /api/sync/events?remote_id=…`).
- Remote steps (`GET /api/sync/remote-workflows/:id`) return `kind`, and the
  settings (the effort included) on a standalone step only.
- Server templates, their export and import, and the [catalog
  pull](#catalog-pull-catalog-syncv1) keep the kind and the settings, the effort
  included (`standaloneEffort`), under their template names. A template or a bundle with a step of a kind this server
  does not know is refused with `422` (`unknown step kind "…"`); it never becomes
  an agent step.

What the hub reports through `POST /ingest`:

- The `workflow.plan` snapshot carries the kind, the four settings and the effort
  (`standalone_effort`, null when inherited). Each step of `GET /api/workflows/:id`
  returns `kind`, and the settings under their template names on a standalone step
  only (`standaloneEffort` included).
- `workflow.created`, `workflow.updated` and the `workflow.plan` snapshot carry
  `recovery_effort` (null = the CLI default). `GET /api/workflows/:id` returns it as
  `recoveryEffort`. See [Efforts](#efforts).
- `usage.snapshot` and `conversation.snapshot` of a standalone step carry
  `data.standalone: true` and `data.step_id`, with the step's own session id. That
  session is never the workflow's own conversation: in `GET /api/workflows/:id`,
  `usage.sessions` (which the context meter reads) has only the workflow's, and
  `usage.standaloneSessions` lists the others, each with `standalone: true` and
  `stepId`. Token totals and costs include both. The agent of a standalone step
  is never shown as the workflow's.
- The agent of a workflow (the change of agent, contracts A1 to A3). A workflow
  that is created or changed on its hub reports `agent`, the runner its steps run
  with, in `workflow.created` and `workflow.updated`. When a change of agent is
  applied, the hub sends `workflow.updated` with the new `agent`, and then one
  `workflow.agent_changed` with exactly `{ from, to, model, effort, step_id,
  step_number }`: `from` and `to` are agent ids; a null `model` or `effort` is the
  CLI default; `step_id` and `step_number` name the first step that will run with
  the new agent, and both are null when no step is pending. The event has no
  `agent` key. A pending or cancelled change sends neither event, and a retry of
  one step with another agent sends no `workflow.agent_changed` either: the
  workflow keeps its agent.
- `recovery_agent` is in `workflow.created`, `workflow.updated` and the
  `workflow.plan` snapshot: the agent id the Failure recovery runs with, or null
  for the workflow's own agent. A hub from before it does not send the key, and
  the server's `GET /api/workflows` answer then omits `recoveryAgent`.
- The server reads a workflow's agent from the newest `workflow.created`,
  `workflow.updated` or `workflow.plan` that names one, ordered by the hub's
  `created_at`, never later than the time the server received it (a batch
  delivered late does not bring an old agent back). Any
  other event that names an agent fills it in only when none of these does, so a
  workflow with one of these events keeps its agent whatever the usage of its
  earlier conversations says. A standalone step's events never name the agent.

See `test/standalone-steps.test.mjs`, `test/change-agent-server.test.mjs` and
`test/change-agent-upgrade.test.mjs`.

### Efforts

How much an agent reasons. A standalone step has one (`standalone_effort`), and a
workflow's Failure recovery has one (`recovery_effort`, on the create and on
`workflow.create`). Each is a level of an agent, or `null`.

Levels per agent (the same table as the hub's `effort.ts`):

| Agent | Levels |
| --- | --- |
| `claude`, `codex` | `low`, `medium`, `high`, `xhigh`, `max` |
| `copilot` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `cursor`, `free-code` | none: their effort goes in the model id, for example `claude-opus-4-8[effort=high]`, and the operator adds that id as a custom model |

Absent and `null`:

- On a create or an add, a key left out means no effort: a standalone step
  inherits, and Failure recovery runs with the CLI default.
- On a `step.edit`, a key left out keeps the stored effort. An explicit `null`
  (or a blank string) clears it: back to inherited, or to the CLI default.
- `null` is the default, never a guessed level. Recovery never inherits the
  workflow's own effort. This server does not send the workflow's own `effort`:
  the hub sets it itself.

Refused, with `400` and `errors[]` (each one with `field`, `code` `effort` and a
message that says why). Nothing is stored or sent:

- a level the named agent does not have (`minimal` with `claude`), and any level
  with `cursor` or `free-code`;
- a level no agent has (`turbo`);
- an effort on a step that is not standalone: an agent step or a command step, and
  an edit of a stored agent step.

A `step.edit` that leaves its kind or runner out is judged on the stored step. A
standalone step with no runner of its own is only checked for a level some agent
has, because the hub checks it against the agent it runs. Template saves answer
`400` when every error is an effort error, and `422` for any other invalid body.

Older hubs: a hub from before efforts sends none of these fields, so its plan and
events read as `null`, and the dashboard shows the CLI default (or "inherited"),
never a guessed level. It also does not read the efforts it is sent: an unknown
key is ignored, so a level sent to it is not applied. Upgrade the hub to use them.

### Server catalog TCP / RCI on remote workflows

| Method | Path | Permission |
| --- | --- | --- |
| PUT | `/api/sync/remote-workflows/:id/tcps` | `client.workflows.manage` and `tcp-tools.read` |
| PUT | `/api/sync/remote-workflows/:id/resource-sets` | `client.workflows.manage` and `rci.read` |

```json
{ "tcp_selections": [{ "tcpId": "…", "toolNames": ["status"] }] }
```

```json
{ "resource_selections": [{ "resourceSetId": "…", "resourceNames": null }] }
```

`toolNames` / `resourceNames` omitted, `null`, or `[]` means the whole
pack/set. Unknown catalog ids are `422 { "error": "unknown_tcp:<id>" }` or
`unknown_resource_set:<id>`. Names that are not on that catalog item are
dropped.

If the client lacks `resources.version === 2` plus the matching domain flag
and `tcp-tool.upsert` / `resource-set.upsert` in `capabilities.commands`, the
server returns `409 capability_unsupported` and does not persist the
selection.

### Upsert then `workflow.set_selection`

Applying a selection (PUT or template merge) saves it, then enqueues, on the
**workflow** `remote_id` sequence:

1. `tcp-tool.upsert` for each referenced server TCP (same id; payload
   `{ resource: { id, name, data: { tags, tools } } }`)
2. `resource-set.upsert` for each referenced resource set
   (`data: { tags, resources }`)
3. `workflow.set_selection` with the full `tcp_selections` /
   `resource_selections` arrays

Those upserts share the workflow pipeline so `claimPendingCommands` delivers
them before `set_selection`. Do not put catalog upserts on the
`resources:<client>:<domain>` channel when attaching them to a workflow.

The hub applies upserts with `origin = "server"` and keeps that id. Hub
PATCH/DELETE of a server-managed TCP or resource set returns `409 { "error":
"server_managed" }` unless the caller is the sync upsert/delete path. The
server does not store “context already injected”; the hub rejects
`workflow.set_selection` after context injection.

See `test/remote-workflow-templates.test.mjs`,
`test/remote-workflow-selections.test.mjs`, and
`test/sync-e2e-smoke.test.mjs`.

### Quota recheck

`workflow.quota_recheck` asks the hub to recheck a workflow's quota wait now, every
applicable window, and to resume the workflow if the usage is back under the threshold
(contract rows S3 and S8). The wait itself is described in [Quota waits](quota-wait.md).

- **Route and payload.** `POST /api/sync/remote-workflows/:id/commands` with
  `{"type": "workflow.quota_recheck", "payload": {"step_keys": ["..."]}}`. The payload has
  the shape of `workflow.resume` (contract row S3): an optional `step_keys` list, kept as
  sent, and other keys dropped. The dashboard's Recheck now sends the step keys of the run
  selection, as its Resume does; `{}` is accepted too. The recheck is per workflow and
  runs no steps, so `step_keys` is accepted for that shape only. A payload that is not an
  object, a `step_keys` that is not a list of step keys, or an unknown type, is `400`.
  Milestone 6 adds no field to this payload, whatever the wait's harness: the hub resolves
  the harness and its current threshold itself.
- **Permission.** `client.workflows.execute`, as `workflow.resume` needs. Without it:
  `403 {"error": "forbidden", "permission": "client.workflows.execute"}`.
- **Capability.** The hub must list `workflow.quota_recheck` in its
  `capabilities.commands`. Otherwise the answer is
  `409 {"error": "capability_unsupported", "required": {"command": "workflow.quota_recheck"}}`,
  and nothing is queued.
- **Queue.** `201 {"command": {...}}` with `status: "pending"`. The command stays in
  `pending_commands` until the hub acks it.
- **Ack.** The hub acks with `POST /api/sync/commands/:id/ack`:
  - a recheck that ran sends `{"status": "applied", "result": {"resumed": <bool>, "quota_wait": <wait or null>}}`.
    `quota_wait` is the hub's wait in its wire shape (snake_case, the S1 data, with the K3
    fields `harness` and `effective_threshold`), or `null` when the wait has cleared. A
    still-waiting result that carries the hub's check time (`last_check_at`) is also a source
    of the wait the server shows: it updates the wait's harness, effective threshold and
    checks. A resumed result is not: the hub reports the clear as its own event (see [How
    `quotaWait` is derived](quota-wait.md#how-quotawait-is-derived)).
  - a recheck with no wait to recheck sends `{"status": "failed", "error": {"code": "no_quota_wait", "message": "..."}}`.
  The server stores the result or the error with the command's status, on the first ack
  only, and an ack for a command of another client is refused.
- **Read back.** Each command carries `result` and `error`, `null` until the ack. The
  command is in `pending_commands` while it is queued, and in the workflow's
  `recent_commands` (the newest 20 commands, any status) after that, so the outcome of a
  command that is no longer queued can be read from `GET /api/sync/remote-workflows/:id`.
- **Event.** A `command.ack` sync event with a `result` or an `error` stores that outcome
  too, when the command has none yet; an outcome already stored is not overwritten.
- **The panel.** The Recheck now button sends this command, and shows the result it reads
  back. See [Quota waits](quota-wait.md#the-recheck-control). The per-harness settings are
  not on this server: they are seen in the hub's Settings → Quota.

## Scheduled series

A schedule is a **series**: every execution is its own remote workflow (an
**instance**) pointing at it through `series_id`, and a series always has
exactly one armed instance, the next execution. The hub runs the schedule
(recurrence, grace window, missed/skipped runs); the server records what the
operator decided and mirrors what the hub reports. A series created here is
managed only by the server: the hub shows it read-only and answers local edits
with `409 server_managed`.

### Data

- `remote_schedule_series`: `id`, `client_id`, `name`, `spec_json`,
  `timezone`, `include_previous`, `state` (`active` | `cancelled` | `broken`),
  `created_by`, `created_at`, `updated_at`.
- `remote_workflows` gains `series_id`, `scheduled_for`, `schedule_state`
  (`armed` | `fired` | `missed` | `cancelled` | `broken`, as the hub reports
  it), `next_run_at`, `archived_at` and `created_by` (`server` for operator
  rows, `hub` for instances the hub cloned). All are included in the list and
  detail responses; the detail response also carries `series`.
- `remote_schedule_notices`: missed/skipped runs reported by the hub.

Migrations are additive and run on every organization database.

### Schedule body

```json
{ "spec": { "kind": "weekly", "days": [1, 3, 5], "time": "21:30" }, "timezone": "Europe/Madrid", "include_previous": true }
```

Validation mirrors `hub/schedule.ts` exactly (the hub re-validates and acks the
command `failed` on disagreement):

| Field | Rule |
| --- | --- |
| `spec.kind` | `once`, `daily` or `weekly` |
| `spec.at` | `once` only: local `YYYY-MM-DDTHH:mm` naming a real date (`2026-02-30` is refused) |
| `spec.time` | `daily` / `weekly` only: `HH:mm`, `00:00`–`23:59` |
| `spec.days` | `weekly` only: at least one, unique integers `0` (Sunday)–`6` |
| `timezone` | an IANA zone in `Intl.supportedValuesOf("timeZone")`, or one Intl accepts and reports back verbatim (`UTC`, links like `Asia/Calcutta`); wrong case and `GMT` aliases are refused |
| `include_previous` | boolean, default `true` |

Keys belonging to another kind are refused, not stripped. A `once` in the past
is not an error here: the hub reports it as missed.

### Operator endpoints

Scheduling requires **both** `client.workflows.execute` and
`client.workflows.manage` (the create itself still needs
`client.workflows.create`). Every endpoint is scoped to the caller's
organization: another org's workflows, clients and series are `404` / absent.

| Endpoint | Effect |
| --- | --- |
| `POST /api/sync/remote-workflows` with `schedule` | creates the series (`created_by: "server"`) and queues `workflow.set_schedule` **after** the create, context, step and selection commands; the response adds `series` and `schedule_command` |
| `PUT /api/sync/remote-workflows/:id/schedule` | full replace. Updates the workflow's live series in place (a `broken` one goes back to `active`); with no series, or a cancelled one, starts a new series with this workflow as its first instance. Queues `workflow.set_schedule` |
| `DELETE /api/sync/remote-workflows/:id/schedule` | queues `workflow.cancel_schedule` and marks the series `cancelled`; already cancelled → `200` with `command: null` |
| `GET /api/sync/schedule-series?client_id=` | series (all clients of the org without the filter) with their `instances` (oldest first) and recent `notices` (`client.read`) |

Errors, checked before anything is persisted:

| Status | `error` | When |
| --- | --- | --- |
| `400` | `errors[]` | invalid schedule body (`schedule.spec.time`, `timezone`, …) |
| `403` | `forbidden` | missing `client.workflows.execute` or `.manage` (`permission` names it) |
| `404` | `remote_workflow_not_found` / `client_not_found` / `schedule_not_found` | unknown (or other-org) workflow or client; DELETE on a workflow with no series |
| `409` | `remote_workflow_busy` | PUT while the workflow is `running`, `waiting` or `paused` (`status` included) |
| `409` | `remote_workflow_deleting` | PUT while the workflow is being deleted |
| `409` | `capability_unsupported` | the client does not list the command in `capabilities.commands`; `required: { command }` |
| `422` | `use_schedule_endpoint` | `workflow.set_schedule` / `workflow.cancel_schedule` sent through `POST …/commands`, which would arm the hub with no series row |

### Commands

Both address the **series**, not a workflow: by the time the hub applies one,
the instance the server last saw may already have fired and been replaced, so
the hub applies it to the series' current live instance. `remote_id` is the
workflow the operator acted on; for a new series it is the workflow that
becomes the first armed instance.

| Command | Payload |
| --- | --- |
| `workflow.set_schedule` | `series_id`, `spec`, `timezone`, `include_previous` |
| `workflow.cancel_schedule` | `series_id` |

### Events

The hub only sends these when the server lists them in
`server_capabilities.events`. See the table in
[`server_capabilities.events`](#server_capabilitiesevents) for what each one
mirrors.

#### `schedule.instance_created`

When an instance fires, the hub clones the next one under a `remote_id` it
generates and announces it with the deterministic event id
`instance-created:<remote_id>`, until the server confirms it.

The event is checked BEFORE it is stored (D19). It is accepted when the series
exists in the client's org, belongs to this client and is not cancelled, the event
`remote_id` is new, and `previous_remote_id` is an instance of the same series.
The server then creates the remote workflow (`created_by: "hub"`, `local_id`
pending, `schedule_state: "armed"`), its steps under the given `step_key`s
(already on the client) and its TCP/RCI selections, and marks the previous
instance `fired`. A standalone step of `steps[]` carries `kind: "standalone"` and
its `standalone_*` settings (the four and the effort), which the server keeps; no other step carries a
`kind`. A resend of an accepted announcement is idempotent: the
event id comes back in `duplicates`. Otherwise it is rejected with one of these
reasons and nothing is written:

| Reason | When |
| --- | --- |
| `unknown_series` | no such series in this org |
| `foreign_series` | the series belongs to another client |
| `series_cancelled` | the series was cancelled on the server |
| `foreign_remote_id` | the `remote_id` belongs to another client |
| `remote_id_conflict` | the `remote_id` is this client's but not an instance of this series |
| `invalid_previous_remote_id` | `previous_remote_id` missing or not an instance of the series |
| `remote_id_required` / `invalid_payload` | no event `remote_id`; missing `series_id`/`name`, or empty/duplicate `step_key`s |

The hub treats a rejection as fatal for the series: it marks it `broken` with
a critical notice until the operator reschedules it.

See `test/schedule-series-db.test.mjs`, `test/schedule-validation.test.mjs`,
`test/remote-workflow-schedule.test.mjs`, `test/schedule-events.test.mjs` and
the scheduled-series smoke in `test/sync-e2e-smoke.test.mjs`.

## Catalog pull (`catalog-sync/v1`)

On-demand pull of the **server-owned** Agent Resources catalog onto a linked
hub. This is not the per-client remote-resource mirror (`sync/v2`) and is not
an operator dashboard route. `isOperatorSyncPath` returns false for
`/api/sync/catalog` so the request stays on `requireSyncClient`.

### `GET /api/sync/catalog`

**Auth.** Same as heartbeat / commands / events: `Target-Device v1` with
`sync:write`, or `Authorization: Bearer <client_token>` when linking mode is
not `required`. No session cookie. `401` when the credential is missing or
invalid (`unauthorized`, `device_not_registered_for_sync`,
`device_link_required`). `403 { "error": "owner_required" }` when the client
has no linked owner (legacy token clients, unlinked devices). `403 { "error":
"scope_forbidden" }` when the device lacks `sync:write`.

An old server that does not implement this route answers `404`; hubs map that
to `catalog_sync_unsupported`.

**Who can pull what.** `listSyncableCatalog(ownerUserId)`: the owner needs
`client.templates.sync` / `client.tcp-tools.sync` / `client.rci.sync` **and**
their role on the resource allowlist. Admin bypasses the allowlist. Empty
allowlist = admins only. See [rbac.md](rbac.md#catalog-sync-allowlists).

**Response.**

```json
{
  "contract_version": "catalog-sync/v1",
  "server_time": "2026-09-27T17:00:00.000Z",
  "owner_id": "user-id",
  "allowed": {
    "templates": true,
    "tcp_tools": true,
    "resource_sets": false
  },
  "templates": [{
    "id": "tpl-id",
    "name": "Release checklist",
    "updatedAt": "2026-09-27T16:00:00.000Z",
    "data": {
      "tags": ["release"],
      "steps": [{ "description": "Ship it" }],
      "tcpSelections": [{ "tcpId": "tcp-id", "toolNames": null }],
      "resourceSelections": [{ "resourceSetId": "rci-id", "resourceNames": null }]
    }
  }],
  "tcp_tools": [{
    "id": "tcp-id",
    "name": "Git",
    "updatedAt": "2026-09-27T16:00:00.000Z",
    "data": { "tags": [], "tools": [{ "name": "status", "tokens": { "TOKEN": "…" } }] }
  }],
  "resource_sets": []
}
```

`allowed` is the owner's four `client.*.sync` flags: `templates`, `tcp_tools`,
`resource_sets` and `pipelines` (true/false even when the arrays are empty).
`allowed.pipelines` is `true` only when the hub also advertises
`resources.pipelines`. A hub without that capability gets no `pipelines` array,
and no template with a command step. See [`pipelines.md`](pipelines.md). In the
same way, a template with a standalone step is left out for a hub that does not
[advertise the kind](#step-kinds-capability). Template `tcpSelections` / `resourceSelections` are
filtered to TCP and RCI ids that appear in the **same** response. TCP `tokens`
use the same shape as a workflow attach / `catalogTcpToResource` upsert — they
are not redacted the way dashboard export bundles are. `syncRoleIds` is never
included.

Hubs upsert the rows with `origin = "server"` and `sync_source` including
`catalog`. See `test/catalog-sync.test.mjs`.

### `GET /api/catalog/sync-roles`

Operator session route (cookie or JWT), not device-authenticated. Any of
`templates.edit`, `tcp-tools.edit`, or `rci.edit`. Returns
`{ "roles": [{ "id", "name" }] }` so the Agent Resources picker can assign
allowlists. `401` without a session; `403` without one of those edit
permissions.

## Errors

| Status | Meaning |
| --- | --- |
| `401` | Missing or invalid session/client token |
| `403` | Authenticated operator lacks the required permission, or a catalog pull has no linked owner (`owner_required`) |
| `404` | Client or remote workflow does not exist; an old server also 404s `GET /api/sync/catalog` |
| `409` | Capability unavailable, state conflict, or reused incompatible idempotency key |
| `422` | Joi validation failed; response includes `errors` |

See `test/remote-resources.test.mjs` for executable compatible-client,
legacy-client, validation, permission, queue, and idempotency examples.
