# Quota waits

A workflow waits for quota when its agent's account is over the threshold in one of
its applicable windows. The hub then holds the launch instead of starting it, and
resumes the same workflow by itself once the usage is back under the threshold.
This page describes what the server does with that wait: the status, the
`quotaWait` it derives, the harness and the effective threshold shown on it, the
dashboard panel, the Targets rule and the Recheck control. The contract rows named
here (S1–S8, K2 and K3) are the ones the hub and the server share; the hub's side is
in its own repository.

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
added. A recheck's answer counts only through the wait it carries (see
[How `quotaWait` is derived](#how-quotawait-is-derived)). The status and `quotaWait` of
one object therefore always agree. The quota lookup is one per page (the list and the series), not
one per row. The dashboard reads the status it is given, so its badge and its Pause and
Resume actions follow the same status.

A wait the hub has not cleared keeps its effect, even when the stored status is finished.
The hub clears a wait when it ends (a `workflow.quota_wait` event with `state: cleared`).

## Where the wait comes from

The hub reports the wait in three ways, and the server reads all three:

- `workflow.quota_wait` events (contract row S1). `state` is `waiting` or `cleared`,
  and a cleared event has an `outcome` (`resumed` or `cancelled`). Every change of a
  wait is reported: start, a recheck that changed it, an operator pause or resume, a
  re-arm after a boot, and the clear.
- the `quota_wait` key of each `workflow.plan` snapshot (contract row S2). It is the
  wait holding the workflow when the plan was taken, or `null`. A plan from a hub that
  predates the key has no key and says nothing about a wait.
- the answer to a recheck (`workflow.quota_recheck`, contract row K2): the `quota_wait` in
  the command's `result` when the hub answered that the wait is still there, with its own
  check time (`last_check_at`). A resumed answer (`null`) says nothing by itself: the hub
  reports the clear as its own `workflow.quota_wait` event, or as a plan with `null`.

The statuses of a local workflow come from `workflow.status_changed` events and from the
plan, as before. A remote workflow's stored status is described in the next section.

## The runners and their windows

A wait comes from one of three runners, and the server shows the runner as the hub sent
it: `claude`, `codex` or `copilot`. Each window in `blockingWindows` keeps the `kind` the
hub names, and the dashboard shows that kind in words:

- `five_hour` reads **5-hour** and `weekly` reads **Weekly** (claude and codex);
- `premium_requests` reads **Premium requests**: the monthly allowance of premium requests
  of a GitHub Copilot account (the hub reports it as monthly, with no window length);
- `ai_credits` reads **AI credits**: the monthly AI-credits allowance of a Copilot account;
- a kind the hub does not name is shown as it was sent.

A Copilot window is never shown as a five-hour or a weekly window. The windows of a
copilot wait are the ones the hub reported with it; the server does not compute them.

An `invalid_reset` wait is a copilot wait whose reset time the hub could not read: its
window has `resetsAt: null` (**reset time unknown** on the panel), and its `nextCheckAt`
is bounded by the hub, so the panel shows a next check like any other wait. It reads as a waiting
workflow, with its next check, like any other wait. It does not fail the workflow or its
milestone.

## The harness and the effective threshold (K3)

A wait says which harness it comes from and the threshold it was checked against. The hub
sends both on every wait it reports (contract row K3, milestone 6):

- `harness`: `claude`, `codex` or `copilot`, the same as the wait's runner. The panel shows
  it in words: **Claude**, **Codex** or **GitHub Copilot**. Any other value is unknown.
- `effective_threshold`: the threshold, in percent, the wait was checked against. The hub
  sends it equal to `threshold_percent`, and also sends `effectiveThreshold` with the same
  value. The server reads `effective_threshold`, and reads `effectiveThreshold` only when
  the snake_case field is missing.

These fields come on the `workflow.quota_wait` event (S1), on a plan's `quota_wait` (S2)
and on a recheck answer's `quota_wait` (K2). The server maps them to `quotaWait.harness`
and `quotaWait.effectiveThreshold` (camelCase), the same way for all three sources.

The per-harness settings (enabled, and the threshold of claude, codex and copilot, each
`null` to inherit the global default) belong to the hub. The hub checks each launch with
the settings of its harness and reports the resulting effective threshold with the wait.
A change reaches this server with the next report of the wait, a `workflow.quota_wait`
event or a recheck answer, and the newer report wins as usual.

**The panel.** The **Harness** row follows Runner, and the **Effective threshold** row
follows Threshold. The Threshold row still shows the `threshold_percent` the hub sent.

**An older hub.** A hub that predates K3 sends neither field. The server does not fail on
it, and it does not guess:

- `quotaWait.harness` and `quotaWait.effectiveThreshold` are `null`. The panel shows
  **Not reported by this hub** for each, in muted text;
- the runner, the threshold the hub sent, the reason, the windows and the rest of the wait
  are shown as before;
- the harness is never read from the runner, and the effective threshold is never read
  from `threshold_percent`.

A wait stored before this milestone loads the same way: its fields are unchanged, and its
two K3 fields are unknown.

**Where the settings are seen.** The per-harness settings are seen and changed only in the
hub's **Settings → Quota**. target-server has no per-harness settings panel and no settings
control, and it does not call the hub's `GET` or `PUT /api/settings/quota`. It shows the
harness and the effective threshold of each wait, as the hub sent them, and nothing more
about the settings.

## How `quotaWait` is derived

The server derives `quotaWait` for every workflow object it returns: the workflow
lists and detail, the workflow names, the remote-workflow views, and the milestones'
workflows and planner in the Target detail. The derivation is in `db.mjs`
(`quotaWaitReader`, `quotaWaitView`, `remoteQuotaWaits`):

- per workflow and per owner. The reads are scoped like the other dashboard reads: a
  dashboard account sees its own rows, and the unrestricted view sees all.
- the newer of three things wins: the latest `workflow.quota_wait` event, the latest plan
  that has a `quota_wait` key, and the newest recheck answer of the workflow (the next
  bullets say how the answer counts). "Newer" is the time the row happened (its
  `created_at`, the hub's clock), not when it was received: a delayed copy of an older
  wait does not outrank a newer clear. A row with no event time counts from when it was
  received. Rows at the same time go by their row order, so the later one wins.
- an instance's own wait. A list filtered to one instance reads that instance's wait,
  even when another instance reports the same workflow id. An unfiltered list reads the
  wait of the instance the row is shown for.
- a wait that is `cleared`, or a plan whose `quota_wait` is `null`, reads as `null`.
- the snake_case payload is mapped to the camelCase shape of contract row S6:
  `runner`, `model`, `stepId`, `operation` (`kind`, `phase`, `manual`, `branch`),
  `reason`, `thresholdPercent`, `harness`, `effectiveThreshold`, `blockingWindows` (`kind`,
  `scope`, `usedPercent`, `resetsAt`), `since`, `nextCheckAt`, `lastCheckAt`, `checks`,
  `pausedByOperator`.
- a recheck answer counts only when it is still waiting and carries the hub's own check
  time (`last_check_at` in its `quota_wait`, the hub's clock). Its time is that check
  time, so a still-waiting answer updates the wait the panel shows: its harness, effective
  threshold, checks and next check. An answer with a `null` wait, a cleared wait, or no
  check time is not a source: the server's own ack time is not the hub's clock, so it
  could outrank a newer hub event. A newer event or plan still wins over an answer. The
  client that sent the answer must belong to the owner, and for a list filtered to one
  instance it must be on that instance's device.
- a remote workflow's wait is read through its hub workflow id (`local_id`) in the
  scope of its client's owner (`clients.owner_user_id`). A client with no owner reads
  only the rows that have no owner.

The reads find a workflow's rows through the index on `(workflow_id, kind, received_at)`,
one lookup per event kind; the order by event time is applied to those rows.
A plan that has steps deletes its workflow's older plans, so the plan history a read
walks stays short; a plan without steps is kept and read in SQL (`json_type`), never
parsed in full. The recheck answers are read through the index on `remote_workflows.local_id`
(`idx_remote_workflows_local`) and on `commands (remote_id, sequence)`.

## The Target rule

A milestone whose workflow is in `quota_wait` is never shown as failed. The hub counts
`quota_wait` as running (`deriveMilestoneStatus`), so a failed milestone whose workflow
waits for quota reads `running` in the Targets read model (`guardQuotaWaits` in
`db.mjs`). The Target detail shows a **waiting for quota** hint in that milestone's
header, after its status badge (`ui/src/components/TargetDetail.tsx`), and the milestone
reads active (`running`), never failed. The hint and the active look come from the
workflow's status `quota_wait`, so a copilot wait is shown the same way as a claude or
codex one. The Target list carries only the milestone statuses, so the hint is in the
Target detail.

## The dashboard panel

On the workflow view, and on the selected remote workflow, a **Quota wait** panel is
shown while `quotaWait` is set (`ui/src/components/QuotaWaitPanel.tsx`). The panel is the
same for every runner. It lists:

- Runner (`copilot` for a Copilot wait), **Harness** (**Claude**, **Codex** or **GitHub
  Copilot**), Model and Reason (for example `premium_requests 96% used`, or
  `invalid_reset`, as the hub sent them);
- Usage: each blocking window with its kind in words (see
  [The runners and their windows](#the-runners-and-their-windows)), its scope when the hub
  names one, its percentage used, and its reset time in the browser's local time, or
  **reset time unknown** when the hub sent none;
- Threshold (the `threshold_percent` the hub sent), **Effective threshold** (the threshold
  the wait was checked against), Since, Last check;
- for an older hub that sends no harness or effective threshold, each of those two rows
  shows **Not reported by this hub**, in muted text. No value is guessed in their place,
  and the runner and the threshold still show;
- Next check: the local time, and a relative time that counts from now (`in 2m 05s`,
  `2m 05s ago`) and updates every second without a reload;
- Checks, and a **Paused by operator** badge when the operator paused the wait.

The panel disappears when a refresh says `quotaWait` is `null`: the views refresh every
4 seconds (the Targets tab every 16), so a resumed workflow loses its panel and its
**Quota wait** badge on the next refresh. The pure rules are in `ui/src/lib/quotaWait.ts`
and are tested in `test/quota-wait-ui.test.mjs`, `test/quota-wait-copilot-ui.test.mjs`,
`test/quota-wait-copilot-read-model.test.mjs`, `test/quota-wait-harness-ui.test.mjs` and
`test/quota-wait-harness-read-model.test.mjs`.

## The Recheck control

The panel's **Recheck now** button sends the command `workflow.quota_recheck` to the same
endpoint, and for the same remote workflow, as `workflow.resume`:
`POST /api/sync/remote-workflows/:id/commands`, with the same payload, `step_keys` (the
steps the run selection holds). The hub's recheck runs no steps, and the server does not
save the selection for a recheck (see [Quota recheck](remote-sync.md#quota-recheck) in the
remote sync document).

- The button is shown only when the selected client's `capabilities.commands` lists
  `workflow.quota_recheck` and the user has `client.workflows.execute`. It does not depend
  on the wait's runner: a copilot wait gets it too. A hub that does not advertise the
  command gets no button.
- While the recheck is queued, the button reads "Recheck sent — waiting for the client…".
- The hub's answer is then shown, read from the command's stored result:
  - `resumed: true`: **Resumed**;
  - `resumed: false` with the wait: **Still waiting · next check in 10m 00s**, the new
    next check of the wait the hub returns, counted from now (or **Still waiting** when the
    hub sends no next check);
  - `no_quota_wait`: "No quota wait to recheck — it has already cleared.", and the detail
    is loaded again once;
  - an error: "Recheck failed: …" with the hub's message, or "Recheck failed." without one;
  - an ack with neither a result nor an error: "Recheck applied on the client.".
- A send the server refuses (`409` for a hub without the command, `403` without the
  permission) shows the reason beside the panel, and nothing is queued.
- The answer is shown beside the panel, not inside it, so it stays visible after the wait
  clears and the panel goes. A recheck that newer commands have pushed out of the lists
  keeps its last answer; one that was still queued then has no answer and is not pending.
- While a recheck is being sent, or is queued and unanswered, the button is disabled, so
  no second recheck is sent from the panel.
- Pause and Resume are unchanged. A paused wait offers Resume; a waiting run offers Pause.
- A still-waiting answer also updates the wait the panel shows: its harness, effective
  threshold, checks and next check (see [How `quotaWait` is derived](#how-quotawait-is-derived)).
- The recheck sends the same payload as before, with no harness field: the hub resolves the
  harness and its current threshold itself.
- The server never resumes a wait on its own. The hub's recheck resumes a workflow only when
  its usage is back under the threshold, and never bypasses a manual pause, so a paused
  wait stays paused after a recheck. The server queues no run command of its own.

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

The Copilot cases (milestone 5) are in `QA/usage-protection-m5/api-cases.mjs`: C1 (the
sync of a copilot wait and of a plan's copilot wait), C4 (a recheck over the threshold
launches nothing; after the renewal exactly one launch) and C5 (an `invalid_reset` wait
shown as waiting, with no false milestone failure). They run against the throwaway server
through its API, and a fixture hub stands in for the copilot agent: no Copilot run is
started, because a real run would use a real account. The same measure counts the
launches, and the C4 launch is the one the fixture reports. The hub's own launch-once logic
is covered on the real hub by the M3 script (C8).

The milestone 6 cases (the harness and the effective threshold, the recheck answer, an
older hub and the stored data) are in `QA/usage-protection-m6/api-cases.mjs`: C1–C6, the
API parts. They run against the throwaway server and hub. The hub's settings are changed
only by the cases that need them, and are restored and checked at the end (R1). The
390 px and 1440 px dashboard is checked in the browser pass of the same QA step.

## What the server does not do

- It does not decide when a wait starts or ends. The hub does, and the server shows what
  the hub reports.
- It does not keep its own copy of the simulated or real usage. The windows are the ones
  the hub reported with the wait.
- It has no status-based KPI or filter, so a waiting workflow is counted where it always
  was. The schedule filter and the Targets filters do not read the workflow status.
- It has no per-harness settings. It does not call the hub's `GET` or `PUT
  /api/settings/quota`, and it has no settings panel or control: the settings are seen and
  changed only in the hub's **Settings → Quota**.
