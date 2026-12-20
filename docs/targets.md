# Targets on the server

A **Target** is a goal a hub works towards: a list of ordered milestones, the
workflows that carry out each one, and a planner workflow that plans the next
milestone. Targets live in the hub, which is the only place they are created and
edited. This server receives what the hub reports, keeps the current state of each
Target and shows it **read only**.

The hub's side (model, planner, when each event is sent) is in
[`../../target/docs/targets.md`](../../target/docs/targets.md). This page covers the
server side only.

## Events

They arrive at `POST /ingest` like every other event, with `workflow_id` and
`session_id` null.

| Kind | `data` | Sent when |
| --- | --- | --- |
| `target.snapshot` | the whole Target, see below | anything in it changed |
| `target.log` | `{ target_id, milestone_id, kind, message, created_at }` | the planner or the operator recorded something |
| `target.removed` | `{ target_id }` | the Target was deleted in the hub |
| `workflow.updated` | the usual fields, plus `target_id` and `milestone_id` | the workflow joined, changed or left a milestone (both null when it is in none) |

A `target.log` entry's `kind` is `wake`, `decision`, `release`, `fail` or `operator`.
Its `milestone_id` may be null and its `message` has at most 500 characters.

`data` of a `target.snapshot`:

```json
{
  "target_id": "…",
  "name": "Store planner",
  "status": "active",
  "planner_paused": false,
  "goal": "…",
  "done_criteria": "…",
  "planner_workflow_id": "…",
  "release_tag_pattern": "store-planner-v0.N.0",
  "milestones": [
    {
      "milestone_id": "…",
      "position": 1,
      "title": "Account menu",
      "status": "done",
      "created_by": "planner",
      "skipped": false,
      "workflow_ids": ["…"],
      "release": { "version": "v0.1.0", "tag": "store-planner-v0.1.0", "created_at": "…" }
    }
  ],
  "updated_at": "…"
}
```

- `status`: `draft`, `active`, `achieved` or `abandoned`.
- A milestone's `status`: `planned`, `ready`, `running`, `waiting`, `failed`, `done`
  or `skipped`. The hub derives it from the milestone's workflows.
- `goal` and `done_criteria` have at most 600 characters. `planner_workflow_id` and
  `release` may be null.
- The hub never reports a Target's instructions or working directories.

A server from before this feature stores these events and ignores them, so a hub may
start reporting first. Fields this server does not know stay in the stored event.

## Quota waits

A milestone whose workflow waits for quota is not failed. The hub counts `quota_wait` as
running, so the Targets read model shows such a milestone as `running`, and the Target
detail shows a "waiting for quota" hint on it. The wait, its derivation and the Recheck
control are in [Quota waits](quota-wait.md).

## Storage

There are no tables for Targets. The newest `target.snapshot` **is** the Target, in the
`events` table, and everything the dashboard shows is read from it and from the
workflows' own events.

- **One snapshot per Target.** Storing a `target.snapshot` deletes the older ones of the
  same `target_id`, in the same transaction (`insertEvent` in `db.mjs`).
- **Removal.** A `target.removed` deletes all the snapshots of that Target, so it
  disappears from the list and its detail answers 404. Its `target.log` events stay.
  This also holds when a hub re-sends a whole batch after losing the response.
- **Owners.** See [Ownership](#ownership): a linked sender replaces its account's
  snapshots and the unowned ones; a sender with no owner replaces only the unowned
  snapshots of its own instance.
- **End of a link.** When a device is revoked, or its hub disconnects, the snapshots it
  reported are deleted: the server will never receive their next change or their
  removal. Their `target.log` events stay. If the hub is linked again to the same
  account, a Target shows again with its next change.
- **Boot clean-up.** `retention.mjs` applies the same replace and remove rules at boot to
  what an older version of this server stored. `target.log` events are never swept.
- **Index.** `idx_events_target`, on `(kind, json_extract(data, '$.target_id'))`. It
  covers only the three `target.*` kinds, so other events cost it nothing.

## Ownership

Target events carry no `workflow_id`, so `/ingest` gives a Target id an owner of its own,
as it does for workflow ids. The first `target.*` event with an owner (a linked device's
account) makes the Target that account's. Until then, it belongs to the instance that
sent its first event.

- An account's Target takes events only from that account. Another account's hub, or a
  hub that reports with the ingest token, gets `rejected` with reason
  `target_owner_mismatch`. That covers snapshots, log entries and removals.
- An unowned Target takes events from its own instance. A linked hub can take it over:
  that is the hub's own history from before it was linked, as for workflows. After that
  it is owned.
- The check also runs for a re-sent event, because a re-sent `target.removed` deletes
  snapshots again.
- A rejected event is dropped by the hub, like any other rejected event.

## API

Both routes are read only: there are no write routes. The reads run in the dashboard's
reader thread and go through the response cache (ETag, refreshed by every ingest), like
the other activity endpoints.

### `GET /api/targets`

`{ "targets": [ … ] }`, newest activity first. The optional `?status=` keeps one
**display status**: `active`, `paused`, `achieved`, `draft` or `abandoned`.

```json
{
  "targetId": "…",
  "name": "Store planner",
  "instanceId": "…",
  "user": "operator@example.com",
  "status": "active",
  "displayStatus": "active",
  "plannerPaused": false,
  "milestoneCount": 3,
  "milestonesDone": 1,
  "milestones": [{ "position": 1, "title": "Account menu", "status": "done" }],
  "current": { "position": 2, "title": "Cart sync" },
  "workflowCount": 2,
  "tokensIn": 212000,
  "tokensOut": 31000,
  "estCost": 5.9,
  "lastActivity": "2026-12-17T10:00:00.000Z"
}
```

- `displayStatus` is `paused` when `status` is `active` and the planner is paused;
  otherwise it equals `status`. So `?status=active` leaves the paused ones out.
- `milestoneCount` counts every milestone, skipped ones included, as the hub's API does.
  The dashboard's "n/m" leaves the skipped ones out, as the hub's screen does.
- `current` is the first milestone that is neither `done` nor `skipped`, or null.
- `workflowCount` counts the milestones' workflows, without the planner.
- `tokensIn`, `tokensOut` and `estCost` add up the milestones' workflows **and** the
  planner. They are the same figures as those rows in `GET /api/workflows`, so a
  Target's total always matches Activity. `estCost` is null when none of them could be
  priced, never 0 (see [pricing.md](pricing.md)). Like each row's own figure, it leaves
  out usage that no pricing rule matches; Activity marks those rows with `>=` or `-`.
- The list adds up only the tokens, cost and last activity of those workflows, through the
  same functions as Activity's rows. It skips the per-workflow status and steps, which
  only the detail shows.
- `lastActivity` is when the last snapshot, or the last event of one of those
  workflows, arrived.

### `GET /api/targets/:targetId`

`{ "target": { … } }` with every field above, and:

```json
{
  "goal": "…",
  "doneCriteria": "…",
  "plannerWorkflowId": "…",
  "releaseTagPattern": "store-planner-v0.N.0",
  "planner": { "workflowId": "…", "name": "…", "agent": "claude", "status": "waiting", "estCost": 1.2 },
  "milestones": [
    {
      "milestoneId": "…",
      "position": 1,
      "title": "Account menu",
      "status": "done",
      "createdBy": "planner",
      "release": { "version": "v0.1.0", "tag": "store-planner-v0.1.0", "createdAt": "…" },
      "workflows": [
        {
          "workflowId": "…",
          "name": "…",
          "status": "completed",
          "steps": { "done": 26, "total": 26 },
          "tokensIn": 212000,
          "tokensOut": 31000,
          "estCost": 5.9
        }
      ]
    }
  ],
  "log": [{ "kind": "decision", "milestoneId": "…", "message": "…", "createdAt": "…" }]
}
```

- `milestones` are in position order. `planner` and each `release` may be null.
- A workflow that is linked in the hub but has reported nothing to this server keeps its
  place, with `status: null` and no cost. The same goes for the planner.
- `log` is newest first and holds the newest 200 entries.
- A Target that does not exist, or is outside the caller's scope, is
  `404 { "error": "unknown_target" }`.

### The workflow's side

Each row of `GET /api/workflows`, and the `workflow` of `GET /api/workflows/:id`, has
`targetId`, `milestoneId` and `target: { name, position, title }`. The ids are the last
ones the hub reported for the workflow. `target` names them, and is null when this
server has no snapshot of that Target. `position` and `title` are null when the snapshot
does not have that milestone. A planner is in no milestone, so its own row has none of
this.

## Visibility

Targets have no read permission of their own. They follow the activity scope of
`/api/workflows` ([rbac.md](rbac.md#activity-scope)):

| Caller | Sees |
| --- | --- |
| `activity.read` | every Target on this server |
| `activity.read.own` | only Targets reported by hubs linked to the caller's account |
| neither | `403 { "error": "forbidden", "permission": "activity.read.own" }` |
| no session | `401 { "error": "unauthorized" }` |

With `activity.read.own`, a Target's totals count only the caller's own workflows, so
naming another account's workflow in a Target reveals nothing about it. Without a scope,
a linked hub's snapshot wins over one sent with no owner. The log comes from the same
sender as that snapshot: its account's entries plus the unowned ones from before the
hub was linked, or, for an unowned Target, its own instance's entries.

## Permission

`client.targets.manage` ("Manage Targets", group "Targets") is defined here and enforced
by the hub: a linked hub needs it for every change to a Target. It travels to the hub in
`owner.permissions` on register and heartbeat. The `admin` role has it; custom roles must
be given it. It gives no access to anything on this server, because there is nothing to
edit here. See [rbac.md](rbac.md#client).

## The dashboard

- **Targets tab**, right after Activity, for whoever sees Activity. It has the totals
  (Targets, Active, Milestones done, Est. cost), the filters All / Active / Paused /
  Achieved, and one row per Target with a coloured segment per milestone. On a phone each
  row is a card.
- **Target detail**: status, the planner's agent and "Read only · edit in the hub"; Goal
  and Done when; the totals; the milestones with their workflows, each with **Open in
  Activity**; the planner, the releases and the planner log. Nothing in it can be edited.
- **Activity**: the workflows table has a Target column, whose chip ("Store planner · M2")
  opens the Target. The head of a workflow's detail shows its Target and milestone.
- **Refresh**: the tab polls its list and its open detail every 16 s, four times less
  often than Activity. Targets change by milestone, and every list read adds up all of
  their workflows.
- The event feed and the kind filter name the three events (`ui/src/api/kinds.ts`).

## Tests and QA

- `test/targets-reads.test.mjs` (storage and reads), `test/targets-routes.test.mjs`
  (routes, scope, cache), `test/targets-ingest-owner.test.mjs` (the ingest owner check
  and the end of a link), `test/targets-ui.test.mjs` (the tab) and
  `test/targets-manage-permission-upgrade.test.mjs` (the permission in an existing
  database).
- `QA/targets-dashboard/api-cases.mjs` runs the API cases C1–C6 against a throwaway
  server on `http://127.0.0.1:8990`. Its header says how to run it.
- The design proposal, in Spanish, is [`targets-dashboard.es.html`](targets-dashboard.es.html).
  Where it differs from this page, this page is right.
