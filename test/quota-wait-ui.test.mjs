/**
 * The quota-wait UI rules (contract row S7), without a browser: the "Quota wait" label and
 * its active tone (ui/src/lib/workflowStatus.ts, Badges.tsx), the panel's fields, the window
 * words, the local and live relative times (ui/src/lib/quotaWait.ts, QuotaWaitPanel.tsx), the
 * Target milestone rules (ui/src/lib/targets.ts, TargetDetail.tsx), the views that show the
 * panel, and the layouts at 390 and 1440 px (global.css). Style of targets-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { ACTIVE_WORKFLOW_STATUSES, isActiveWorkflowStatus, isWorkingWorkflowStatus, workflowStatusLabel } from "../ui/src/lib/workflowStatus.ts";
import {
	formatLocalTime,
	percentValue,
	quotaWaitPanelVisible,
	quotaWaitView,
	quotaWindowKindLabel,
	relativeToNow,
	runInFlightLabel,
} from "../ui/src/lib/quotaWait.ts";
import { milestoneLook, milestoneWaitsForQuota } from "../ui/src/lib/targets.ts";
import { QUOTA_RECHECK_COMMAND, quotaRecheckAvailable, quotaRecheckInFlight, quotaRecheckOutcome } from "../ui/src/lib/quotaWait.ts";
import { summarizeEvent } from "../ui/src/lib/eventSummary.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
/** The ISO time `seconds` after NOW (negative = before it). */
const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const local = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const WINDOW = { kind: "five_hour", scope: "account", usedPercent: 95, resetsAt: "2026-12-20T17:00:00.000Z" };
/** A QuotaWait (S6, camelCase) as a workflow object carries it, with overrides. */
const wait = (over = {}) => ({
	runner: "claude",
	model: "claude-haiku-5-5",
	stepId: "step-1",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "five_hour 95% used",
	thresholdPercent: 90,
	blockingWindows: [WINDOW],
	since: at(-60),
	nextCheckAt: at(125),
	lastCheckAt: at(-60),
	checks: 1,
	pausedByOperator: false,
	...over,
});

test("the status reads as Quota wait, is active and is not working", () => {
	assert.equal(workflowStatusLabel("quota_wait"), "Quota wait");
	assert.equal(workflowStatusLabel("running"), "running", "other statuses read as they are");
	assert.equal(workflowStatusLabel(null), "unknown");
	assert.ok(ACTIVE_WORKFLOW_STATUSES.includes("quota_wait"));
	assert.equal(isActiveWorkflowStatus("quota_wait"), true);
	assert.equal(isWorkingWorkflowStatus("quota_wait"), false, "held, not running: no progress animation");
});

test("the window kinds read in words; a kind the hub does not name is shown as sent", () => {
	assert.equal(quotaWindowKindLabel("five_hour"), "5-hour");
	assert.equal(quotaWindowKindLabel("weekly"), "Weekly");
	assert.equal(quotaWindowKindLabel("monthly"), "monthly");
	assert.equal(quotaWindowKindLabel(null), "window");
});

test("relative times count from the clock they are given, and read `now` within a second", () => {
	assert.equal(relativeToNow(at(125), NOW), "in 2m 05s");
	assert.equal(relativeToNow(at(-125), NOW), "2m 05s ago");
	assert.equal(relativeToNow(at(3700), NOW), "in 1h 01m");
	assert.equal(relativeToNow(at(0), NOW), "now");
	assert.equal(relativeToNow(new Date(NOW + 999).toISOString(), NOW), "now");
	assert.equal(relativeToNow(new Date(NOW + 1000).toISOString(), NOW), "in 1s");
	assert.equal(relativeToNow(null, NOW), null);
	assert.equal(relativeToNow("not a time", NOW), null);
});

test("local times are the browser's, and an unreadable time is no time", () => {
	assert.equal(formatLocalTime("2026-12-20T17:00:00.000Z"), local("2026-12-20T17:00:00.000Z"));
	assert.equal(formatLocalTime(null), null);
	assert.equal(formatLocalTime("x"), null);
});

test("the panel's fields follow the S7 list, in words, with the windows' scope only when the hub sends one", () => {
	const view = quotaWaitView(wait(), NOW);
	assert.equal(view.runner, "claude");
	assert.equal(view.model, "claude-haiku-5-5");
	assert.equal(view.reason, "five_hour 95% used");
	assert.equal(view.threshold, "90%");
	assert.equal(view.since, local(at(-60)));
	assert.equal(view.lastCheck, local(at(-60)));
	assert.deepEqual(view.nextCheck, { absolute: local(at(125)), relative: "in 2m 05s" });
	assert.equal(view.checks, "1");
	assert.equal(view.pausedByOperator, false);
	assert.deepEqual(view.windows, [{ kind: "5-hour", scope: "account", used: "95% used", resets: `resets ${local(WINDOW.resetsAt)}` }]);

	const bare = quotaWaitView(wait({ blockingWindows: [{ kind: "weekly", scope: null, usedPercent: 94.6, resetsAt: null }] }), NOW);
	assert.deepEqual(bare.windows, [{ kind: "Weekly", scope: null, used: "94.6% used", resets: "reset time unknown" }]);
	const unknownUse = quotaWaitView(wait({ blockingWindows: [{ kind: "weekly", scope: "", usedPercent: null, resetsAt: null }] }), NOW);
	assert.equal(unknownUse.windows[0].used, "usage unknown");
	assert.equal(unknownUse.windows[0].scope, null, "an empty scope is no scope");
});

test("a usage percentage keeps its decimal and rounds down, so a value under the threshold never reads as crossed", () => {
	assert.equal(percentValue(95), "95", "a whole value reads whole");
	assert.equal(percentValue(94.6), "94.6");
	assert.equal(percentValue(89.96), "89.9", "under 90, so not shown as 90");
	assert.equal(percentValue(0), "0");
	assert.equal(percentValue(90.0), "90");
	const view = quotaWaitView(wait({ blockingWindows: [{ kind: "weekly", scope: null, usedPercent: 89.96, resetsAt: null }] }), NOW);
	assert.equal(view.windows[0].used, "89.9% used");
});

test("a value the hub did not send reads as a dash; a missing next check has no relative time", () => {
	const view = quotaWaitView(
		wait({ runner: null, model: null, reason: null, thresholdPercent: null, since: null, lastCheckAt: null, nextCheckAt: null, blockingWindows: [] }),
		NOW,
	);
	assert.equal(view.runner, "—");
	assert.equal(view.model, "—");
	assert.equal(view.reason, "—");
	assert.equal(view.threshold, "—");
	assert.equal(view.since, "—");
	assert.equal(view.lastCheck, "—");
	assert.equal(view.nextCheck, null);
	assert.deepEqual(view.windows, []);
});

test("paused by the operator, and the checks count, come through", () => {
	assert.equal(quotaWaitView(wait({ pausedByOperator: true }), NOW).pausedByOperator, true);
	assert.equal(quotaWaitView(wait({ checks: 12 }), NOW).checks, "12");
});

test("the panel shows while there is a wait, and is gone when the wait is null", () => {
	assert.equal(quotaWaitPanelVisible(wait()), true);
	assert.equal(quotaWaitPanelVisible(null), false);
	assert.equal(quotaWaitPanelVisible(undefined), false);
});

test("a run held for quota is waiting, not running", () => {
	assert.equal(runInFlightLabel("quota_wait"), "Waiting for quota…");
	assert.equal(runInFlightLabel("running"), "Running…");
	assert.equal(runInFlightLabel(null), "Running…");
});

test("a milestone whose workflow waits for quota is never shown as failed", () => {
	const waiting = [{ status: "quota_wait" }];
	assert.equal(milestoneWaitsForQuota(waiting), true);
	assert.equal(milestoneWaitsForQuota([{ status: "failed" }, { status: null }]), false);
	assert.equal(milestoneWaitsForQuota([]), false);
	assert.equal(milestoneLook("failed", waiting), "running");
	assert.equal(milestoneLook("failed", [{ status: "failed" }]), "failed", "a real failure stays a failure");
	assert.equal(milestoneLook("failed", []), "failed");
	assert.equal(milestoneLook("running", waiting), "running");
	assert.equal(milestoneLook("done", waiting), "done");
	assert.equal(milestoneLook("waiting", waiting), "waiting");
});

test("the event feed reads a status change to a quota wait as Quota wait, active and not failed", () => {
	const summary = summarizeEvent("workflow.status_changed", { from: "running", to: "quota_wait" });
	assert.equal(summary.headline, "running → Quota wait");
	assert.equal(summary.tone, "info");
});

test("the Quota wait badge: the attention tone with a steady dot, and the label is the one the status shows", () => {
	const badges = read("../ui/src/components/Badges.tsx");
	assert.match(badges, /quota_wait: "badge badge--attention"/);
	assert.match(badges, /status === "quota_wait" \? <span className="badge__dot badge__dot--steady" \/>/);
	assert.match(badges, /\{label \?\? workflowStatusLabel\(status\)\}/);
	assert.match(badges, /import \{ workflowStatusLabel \} from "\.\.\/lib\/workflowStatus\.ts";/);
	// The pulse stays with running and recovering only.
	assert.match(badges, /status === "running" \|\| status === "recovering" \? <span className="badge__dot" \/>/);
});

test("the workflow view shows the panel under its header, from the workflow's quotaWait", () => {
	const view = read("../ui/src/components/WorkflowDetail.tsx");
	assert.match(view, /import \{ QuotaWaitPanel \} from "\.\/QuotaWaitPanel\.tsx";/);
	assert.match(view, /<QuotaWaitPanel wait=\{w\.quotaWait\} \/>/);
	assert.ok(view.indexOf("<QuotaWaitPanel") < view.indexOf('className="wf-view-switch"'), "under the header, above the steps");
});

test("the remote workflow view shows the same panel, and says a held run is waiting for quota", () => {
	const remote = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(remote, /import \{ QuotaWaitPanel \} from "\.\/QuotaWaitPanel\.tsx";/);
	assert.match(remote, /<QuotaWaitPanel wait=\{selected\.quotaWait\}>/);
	assert.match(remote, /if \(status === "quota_wait"\) \{\s*return \{ tone: "info", message: "Waiting for quota on the client/);
	assert.match(remote, /\? runInFlightLabel\(selected\?\.status\)/);
});

test("the panel: its fields, the live next check and the Paused by operator note, gone with the wait", () => {
	const panel = read("../ui/src/components/QuotaWaitPanel.tsx");
	for (const label of ["Runner", "Model", "Reason", "Usage", "Threshold", "Since", "Last check", "Next check", "Checks"]) {
		assert.ok(panel.includes(`<dt>${label}</dt>`), label);
	}
	assert.match(panel, /aria-label="Quota wait"/);
	assert.match(panel, /<h3>Quota wait<\/h3>/);
	assert.match(panel, /wait\.pausedByOperator \? <span className="badge badge--warn">Paused by operator<\/span>/);
	assert.match(panel, /if \(!quotaWaitPanelVisible\(wait\)\) return null;/);
	// The relative times tick once a second while the panel is shown, and the timer is cleared with it.
	assert.match(panel, /const TICK_MS = 1000;/);
	assert.match(panel, /setInterval\(\(\) => setNowMs\(Date\.now\(\)\), TICK_MS\)/);
	assert.match(panel, /return \(\) => clearInterval\(timer\);/);
	assert.match(panel, /\}, \[shown\]\);/);
	// Usage: each blocking window, with its scope only when set.
	assert.match(panel, /\{w\.scope \? <span className="mono">\{w\.scope\}<\/span> : null\}/);
});

test("the Targets tab: a waiting milestone shows the hint and the running look, never the failed one", () => {
	const detail = read("../ui/src/components/TargetDetail.tsx");
	assert.match(detail, /const look = milestoneLook\(m\.status, m\.workflows\);/);
	assert.match(detail, /<span className=\{`target-dot target-status--\$\{look\}`\}/);
	assert.match(detail, /<StatusBadge status=\{look\} \/>/);
	assert.match(detail, /milestoneWaitsForQuota\(m\.workflows\) \? <span className="target-quota-hint" data-quota-hint>waiting for quota<\/span>/);
	// The Target's workflow rows read their status through StatusBadge, so they show the same label.
	assert.match(detail, /<StatusBadge status=\{status\} label=\{status === null \? "not reported" : workflowStatusLabel\(status\)\} \/>/);
});

test("layouts: the panel and the hint have styles; the stacked layout is at 640 px, a width the repo lists", () => {
	const css = read("../ui/src/styles/global.css");
	assert.match(css, /\.quota-wait \{ display: grid;/);
	assert.match(css, /\.quota-wait__grid \{ display: grid; grid-template-columns: max-content minmax\(0, 1fr\);/);
	assert.match(css, /\.quota-wait__grid dd \{ margin: 0; min-width: 0; overflow-wrap: anywhere; \}/);
	assert.match(css, /\.target-quota-hint \{ color: var\(--attention-700\);/);
	const phoneBlock = css.slice(css.indexOf("@media (max-width: 640px) {\n\t.quota-wait__grid"));
	assert.match(phoneBlock, /\.quota-wait__grid \{ grid-template-columns: minmax\(0, 1fr\); gap: 0; \}/);
	const breakpoints = read("../ui/src/lib/breakpoints.ts");
	assert.match(breakpoints, /phone: 640,/);
});

test("no workflow status is shown raw: the Target lines, the schedule message and the sync feed read the label", () => {
	const detail = read("../ui/src/components/TargetDetail.tsx");
	assert.match(detail, /<StatusBadge status=\{status\} label=\{status === null \? "not reported" : workflowStatusLabel\(status\)\} \/>/);
	const remote = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(remote, /return `Workflow status → \$\{workflowStatusLabel\(ev\.payload\.to\)\}`;/);
	assert.match(remote, /this workflow is \$\{workflowStatusLabel\(selected\.status\)\}; its schedule/);
	assert.doesNotMatch(remote, /Workflow status → \$\{ev\.payload\.to\}/);
	assert.doesNotMatch(remote, /this workflow is \$\{selected\.status\}/);
});

test("the recheck shows only with the hub's advertised command and the execute permission", () => {
	assert.equal(QUOTA_RECHECK_COMMAND, "workflow.quota_recheck");
	assert.equal(quotaRecheckAvailable(["workflow.resume", "workflow.quota_recheck"], true), true);
	assert.equal(quotaRecheckAvailable(["workflow.resume", "workflow.quota_recheck"], false), false, "no execute permission");
	assert.equal(quotaRecheckAvailable(["workflow.resume"], true), false, "an older hub does not advertise it");
	assert.equal(quotaRecheckAvailable(null, true), false);
	assert.equal(quotaRecheckAvailable(undefined, true), false);
});

test("no second recheck is sent while one is being sent or is queued and unanswered", () => {
	assert.equal(quotaRecheckInFlight([], false), false);
	assert.equal(quotaRecheckInFlight([], true), true, "a send in progress");
	assert.equal(quotaRecheckInFlight([{ type: "workflow.resume" }], false), false, "another command does not block");
	assert.equal(quotaRecheckInFlight([{ type: "workflow.quota_recheck" }], false), true, "a queued recheck blocks");
});

test("the outcome reads pending, then Resumed, Still waiting with the next check, no_quota_wait, failed or applied", () => {
	const now = Date.parse("2026-12-20T12:00:00.000Z");
	const nextIn125 = new Date(now + 125_000).toISOString();
	assert.equal(quotaRecheckOutcome(null, now, false), null, "nothing sent");
	assert.deepEqual(quotaRecheckOutcome(null, now, true), { kind: "pending", text: "Recheck sent — waiting for the client…" }, "sent, not listed yet");
	assert.deepEqual(quotaRecheckOutcome({ status: "pending", result: null, error: null }, now), {
		kind: "pending",
		text: "Recheck sent — waiting for the client…",
	});
	assert.deepEqual(quotaRecheckOutcome({ status: "delivered", result: null, error: null }, now).kind, "pending");
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: { resumed: true, quota_wait: null }, error: null }, now), {
		kind: "resumed",
		text: "Resumed",
	});
	assert.deepEqual(
		quotaRecheckOutcome({ status: "acked", result: { resumed: false, quota_wait: { next_check_at: nextIn125 } }, error: null }, now),
		{ kind: "still_waiting", text: "Still waiting · next check in 2m 05s" },
	);
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: { resumed: false, quota_wait: null }, error: null }, now), {
		kind: "still_waiting",
		text: "Still waiting",
	});
	assert.deepEqual(
		quotaRecheckOutcome({ status: "failed", result: null, error: { code: "no_quota_wait", message: "none" } }, now),
		{ kind: "no_quota_wait", text: "No quota wait to recheck — it has already cleared." },
	);
	assert.deepEqual(quotaRecheckOutcome({ status: "failed", result: null, error: { code: "boom", message: "the hub restarted" } }, now), {
		kind: "failed",
		text: "Recheck failed: the hub restarted",
	});
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: null, error: null }, now), {
		kind: "applied",
		text: "Recheck applied on the client.",
	});
});

test("a failed ack with no error object reads as failed, not as applied", () => {
	const now = Date.parse("2026-12-20T12:00:00.000Z");
	assert.deepEqual(quotaRecheckOutcome({ status: "failed", result: null, error: null }, now), { kind: "failed", text: "Recheck failed." });
	assert.deepEqual(quotaRecheckOutcome({ status: "failed", result: null, error: undefined }, now), { kind: "failed", text: "Recheck failed." });
	assert.deepEqual(quotaRecheckOutcome({ status: "applied", result: null, error: null }, now), { kind: "applied", text: "Recheck applied on the client." });
});

test("the remote panel: the button, its blocking, the send, the refresh on no_quota_wait, and Pause/Resume unchanged", () => {
	const remote = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(remote, /recheckAvailable \? \(/, "the button only when available");
	assert.match(remote, /const recheckAvailable = selected != null && quotaRecheckAvailable\(selectedClient\?\.capabilities\?\.commands, permissions\.execute\);/);
	assert.match(remote, /disabled=\{recheckBlocked\}/);
	assert.match(remote, /\{recheckSending \? "Sending…" : "Recheck now"\}/);
	// The recheck is addressed and sent like workflow.resume: the same endpoint, and the same payload (step_keys).
	assert.match(remote, /enqueueRemoteCommand\(selected\.id, \{ type: QUOTA_RECHECK_COMMAND, payload: runPayload\(\) \}\)/);
	assert.match(remote, /runCommand\(`workflow\.\$\{runAction\}`, runPayload\(\)\)/);
	assert.match(remote, /const recheckBlocked = quotaRecheckInFlight\(pendingCommands, recheckSending\) \|\| recheckOutcome\?\.kind === "pending";/);
	assert.match(remote, /const noWaitCommandId = recheckOutcome\?\.kind === "no_quota_wait"/);
	assert.match(remote, /if \(noWaitCommandId\) onRefresh\(\);/);
	assert.match(remote, /const recheckListed = recheckSentHere\s*\?/);
	assert.match(remote, /const recheckShown = recheckListed \?\? \(recheckLastSeen && !\["pending", "delivered"\]\.includes\(recheckLastSeen\.status\) \? recheckLastSeen : null\);/);
	assert.match(remote, /const recheckOutcome = quotaRecheckOutcome\(recheckShown, Date\.now\(\), recheckSentHere && recheckListed == null && recheckLastSeen == null\);/);
	assert.match(remote, /useEffect\(\(\) => \{\s*if \(recheckListed\) setRecheckSeen\(recheckListed\);\s*\}, \[recheckListed\]\);/);
	assert.match(remote, /\.\.\.\(detail\?\.recent_commands \?\? \[\]\)/);
	assert.match(remote, /role="status"/);
	assert.match(remote, /setRecheckError\(\{ remoteId: selected\.id, message: /, "the send error is scoped to its workflow");
	assert.match(remote, /const recheckErrorHere = recheckError && selected && recheckError\.remoteId === selected\.id \? recheckError\.message : null;/);
	// The outcome and the error sit outside the panel, so they stay after the wait clears and the panel goes.
	const panelEnd = remote.indexOf("</QuotaWaitPanel>");
	const statusBlock = remote.indexOf('<div className="quota-wait__status">');
	assert.ok(panelEnd > 0 && statusBlock > panelEnd, "the status block follows the panel, not inside it");
	assert.match(remote, /\{recheckOutcome \|\| recheckErrorHere \? \(/);
	assert.match(remote, /disabled=\{busy \|\| !isRunningOnClient\}\s*onClick=\{\(\) => void runCommand\("workflow\.pause"\)\}/);
	const quota = read("../ui/src/components/QuotaWaitPanel.tsx");
	assert.match(quota, /\{children \? <footer className="quota-wait__actions">\{children\}<\/footer> : null\}/);
});

