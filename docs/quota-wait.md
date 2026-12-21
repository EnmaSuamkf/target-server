# Quota waits

A workflow waits for quota when its agent's account is over the threshold in one of
its applicable windows. The hub then holds the launch instead of starting it, and
resumes the same workflow by itself once the usage is back under the threshold.
This page describes what the server does with that wait: the status, the
`quotaWait` it derives, the dashboard panel, the Targets rule and the Recheck
control. The contract rows named here (S1–S8) are the ones the hub and the server
share; the hub's side is in its own repository.

## The status

A waiting workflow has the status `quota_wait`. The server accepts it as a status
everywhere a status decides something:

- it is an active run (`ACTIVE_WORKFLOW_STATUSES` in `ui/src/lib/workflowStatus.ts`):
  active, not working, so the progress bar does not animate;
- a remote workflow in `quota_wait` answers a schedule change with
  `409 remote_workflow_busy`, as a running one does (`SCHEDULE_BUSY_STATUSES` in
  `server.mjs` and in the remote panel);
- it is shown as **Quota wait** in the lists, the cards, the workflow view, the series
  view, the remote list and detail, and the Target lines (the badge is in
  `ui/src/components/Badges.tsx`; the label is `workflowStatusLabel`).

A paused wait (the operator paused the workflow while it waited) has the status
`paused`, with `quotaWait.pausedByOperator` set.

## The status of a remote workflow

A remote workflow's stored status (`remote_workflows.status`) comes only from the hub's
`workflow.status_changed` sync events. The hub sends none for a status it sets inside a
sync command handler (start, pause), so a remote workflow held for quota can still be
stored as `pending`. The server therefore derives the effective status on read, in one
helper (`effectiveRemoteStatus` in `db.mjs`):

- while the remote workflow's `quotaWait` is set and its stored status is not `deleting`,
  the effective status is `paused` when `quotaWait.pausedByOperator` is true, and
  `quota_wait` otherwise;
- in every other case it is the stored status: a remote workflow without a wait, one
  whose wait has cleared, and `deleting`, which a wait never replaces.

The effective status is what the server returns as `status`: in the remote list, the
remote detail and the series instances. The schedule route checks it too, so a schedule
change during a wait answers `409 remote_workflow_busy` with that status. The status is
derived on read: it is never written to `remote_workflows.status`, no table or column is
added, and no status is taken from a command ack. The status and `quotaWait` of one object
therefore always agree. The quota lookup is one per page (the list and the series), not
one per row. The dashboard reads the status it is given, so its badge and its Pause and
Resume actions follow the same status.

A wait the hub has not cleared keeps its effect, even when the stored status is finished.
The hub clears a wait when it ends (a `workflow.quota_wait` event with `state: cleared`).

## Where the wait comes from

The hub reports the wait in two ways, and the server reads both:

- `workflow.quota_wait` events (contract row S1). `state` is `waiting` or `cleared`,
  and a cleared event has an `outcome` (`resumed` or `cancelled`). Every change of a
  wait is reported: start, a recheck that changed it, an operator pause or resume, a
  re-arm after a boot, and the clear.
- the `quota_wait` key of each `workflow.plan` snapshot (contract row S2). It is the
  wait holding the workflow when the plan was taken, or `null`. A plan from a hub that
  predates the key has no key and says nothing about a wait.

The statuses of a local workflow come from `workflow.status_changed` events and from the
plan, as before. A remote workflow's stored status is described in the next section.

## How `quotaWait` is derived

The server derives `quotaWait` for every workflow object it returns: the workflow
lists and detail, the workflow names, the remote-workflow views, and the milestones'
workflows and planner in the Target detail. The derivation is in `db.mjs`
(`quotaWaitReader`, `quotaWaitView`, `remoteQuotaWaits`):

- per workflow and per owner. The reads are scoped like the other dashboard reads: a
  dashboard account sees its own rows, and the unrestricted view sees all.
- the newer of two things wins: the latest `workflow.quota_wait` event, and the latest
  plan that has a `quota_wait` key. "Newer" is the time the row happened (its
  `created_at`, the hub's clock), not when it was received: a delayed copy of an older
  wait does not outrank a newer clear. A row with no event time counts from when it was
  received. Rows at the same time go by their row order, so the later one wins.
- an instance's own wait. A list filtered to one instance reads that instance's wait,
  even when another instance reports the same workflow id. An unfiltered list reads the
  wait of the instance the row is shown for.
- a wait that is `cleared`, or a plan whose `quota_wait` is `null`, reads as `null`.
- the snake_case payload is mapped to the camelCase shape of contract row S6:
  `runner`, `model`, `stepId`, `operation` (`kind`, `phase`, `manual`, `branch`),
  `reason`, `thresholdPercent`, `blockingWindows` (`kind`, `scope`, `usedPercent`,
  `resetsAt`), `since`, `nextCheckAt`, `lastCheckAt`, `checks`, `pausedByOperator`.
- a remote workflow's wait is read through its hub workflow id (`local_id`) in the
  scope of its client's owner (`clients.owner_user_id`). A client with no owner reads
  only the rows that have no owner.

The reads find a workflow's rows through the index on `(workflow_id, kind, received_at)`,
one lookup per event kind; the order by event time is applied to those rows.
A plan that has steps deletes its workflow's older plans, so the plan history a read
walks stays short; a plan without steps is kept and read in SQL (`json_type`), never
parsed in full.

## The Target rule

A milestone whose workflow is in `quota_wait` is never shown as failed. The hub counts
`quota_wait` as running (`deriveMilestoneStatus`), so a failed milestone whose workflow
waits for quota reads `running` in the Targets read model (`guardQuotaWaits` in
`db.mjs`). The Target detail shows a **waiting for quota** hint on that milestone
(`ui/src/components/TargetDetail.tsx`). The Target list carries only the milestone
statuses, so the hint is in the Target detail.

## The dashboard panel

On the workflow view, and on the selected remote workflow, a **Quota wait** panel is
shown while `quotaWait` is set (`ui/src/components/QuotaWaitPanel.tsx`). It lists:

- Runner, Model and Reason;
- Usage: each blocking window with its kind (5-hour or Weekly), its scope when the
  hub names one, its percentage used, and its reset time in the browser's local time;
- Threshold, Since, Last check;
- Next check: the local time, and a relative time that counts from now (`in 2m 05s`,
  `2m 05s ago`) and updates every second without a reload;
- Checks, and a **Paused by operator** badge when the operator paused the wait.

The panel disappears when a refresh says `quotaWait` is `null`. The pure rules are in
`ui/src/lib/quotaWait.ts` and are tested in `test/quota-wait-ui.test.mjs`.

## The Recheck control

The panel's **Recheck now** button sends the command `workflow.quota_recheck` through
the command route the server already has, `POST /api/sync/remote-workflows/:id/commands`
(see [Quota recheck](remote-sync.md#quota-recheck) in the remote sync document). The
button is shown only when the selected client's `capabilities.commands` lists
`workflow.quota_recheck` and the user has `client.workflows.execute`.

- While the recheck is queued, the button reads "Recheck sent — waiting for the client…".
- The hub's answer is then shown: "Resumed", or "Still waiting · next check in …"
  from the wait the hub returns. The answer comes from the command's stored result,
  read on the remote workflow's detail.
- When the hub answers `no_quota_wait`, the panel says the wait has already cleared and
  loads the detail once.
- The answer is shown beside the panel, not inside it, so it stays visible after the wait
  clears and the panel goes. A recheck that newer commands have pushed out of the lists
  keeps its last answer; one that was still queued then has no answer and is not pending.
- While a recheck is being sent, or is queued and unanswered, the button is disabled, so
  no second recheck is sent from the panel.
- Pause and Resume are unchanged. A paused wait offers Resume; a waiting run offers Pause.

The server does not block a second recheck sent by another route. The panel's guard is
the only one.

## Launch count (the measure of the QA cases)

The QA cases count launches with one measure: the number of `step.started` events with
`data.phase === "exec"` that the hub reported for the workflow, read through
`GET /api/events?workflow=<hub workflow id>&kind=step.started`. Each QA workflow has one
trivial step, so the count is how many times that step was launched. The expected
counts are 0 while usage is over, and 1 after the resume or the renewed recheck.
`QA/usage-protection-m3/api-cases.mjs` documents the measure in its header and writes the
counts to `api-results.json`.

## What the server does not do

- It does not decide when a wait starts or ends. The hub does, and the server shows what
  the hub reports.
- It does not keep its own copy of the simulated or real usage. The windows are the ones
  the hub reported with the wait.
- It has no status-based KPI or filter, so a waiting workflow is counted where it always
  was. The schedule filter and the Targets filters do not read the workflow status.
