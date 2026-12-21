/**
 * The Recheck now control for a GitHub Copilot quota wait (milestone 5, contract row S3), without a browser:
 * the control is shown only when the hub advertises workflow.quota_recheck and the user may execute the
 * workflow; it sends workflow.quota_recheck to the same endpoint, for the same remote workflow, with the same
 * payload as workflow.resume (step_keys); the outcome reads Resumed, Still waiting (with the copilot wait's
 * next check) or the hub's error; no_quota_wait refreshes the view once. Pure helpers from
 * ui/src/lib/quotaWait.ts, and source checks of RemoteWorkflowsPanel.tsx. Fixtures only, no network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { QUOTA_RECHECK_COMMAND, quotaRecheckAvailable, quotaRecheckInFlight, quotaRecheckOutcome } from "../ui/src/lib/quotaWait.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
/** The ISO time `seconds` after NOW (negative = before it). */
const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const panelSource = () => read("../ui/src/components/RemoteWorkflowsPanel.tsx");

/** The capabilities.commands of a hub that advertises the recheck, with the run commands it has always had. */
const ADVERTISED = ["workflow.start", "workflow.resume", "workflow.pause", QUOTA_RECHECK_COMMAND];

test("state: hidden unless the hub advertises workflow.quota_recheck and the user may execute the workflow", () => {
	assert.equal(QUOTA_RECHECK_COMMAND, "workflow.quota_recheck");
	assert.equal(quotaRecheckAvailable(ADVERTISED, true), true, "advertised, and the user may execute");
	assert.equal(quotaRecheckAvailable(ADVERTISED, false), false, "advertised, but no execute permission: hidden");
	assert.equal(quotaRecheckAvailable(["workflow.start", "workflow.resume", "workflow.pause"], true), false, "an older hub: hidden");
	assert.equal(quotaRecheckAvailable([], true), false, "no commands advertised: hidden");
	assert.equal(quotaRecheckAvailable(null, true), false, "no capabilities known: hidden");
	assert.equal(quotaRecheckAvailable(undefined, true), false, "no client: hidden");
	assert.equal(quotaRecheckAvailable(["workflow.quota_recheck_all"], true), false, "a similar name is not the command");
});

test("the control reads the hub's advertised commands only, never the wait's runner (a copilot wait gets it too)", () => {
	const remote = panelSource();
	const available = remote.slice(remote.indexOf("const recheckAvailable ="), remote.indexOf("const recheckBlocked"));
	assert.match(available, /quotaRecheckAvailable\(selectedClient\?\.capabilities\?\.commands, permissions\.execute\)/);
	assert.doesNotMatch(available, /runner/, "the availability does not depend on the runner");
	// The button sits inside the Quota wait panel, whatever the wait's runner is.
	assert.match(remote, /<QuotaWaitPanel wait=\{selected\.quotaWait\}>\s*\{recheckAvailable \? \(/);
});

test("state: sent and not listed yet, or queued and unanswered: pending, and no second recheck while it is", () => {
	assert.deepEqual(quotaRecheckOutcome(null, NOW, true), { kind: "pending", text: "Recheck sent — waiting for the client…" });
	assert.equal(quotaRecheckOutcome(null, NOW, false), null, "nothing sent, nothing to show");
	assert.equal(quotaRecheckOutcome({ status: "pending", result: null, error: null }, NOW).kind, "pending");
	assert.equal(quotaRecheckOutcome({ status: "delivered", result: null, error: null }, NOW).kind, "pending");
	assert.equal(quotaRecheckInFlight([], true), true, "a send in progress blocks another");
	assert.equal(quotaRecheckInFlight([{ type: QUOTA_RECHECK_COMMAND }], false), true, "a queued recheck blocks another");
	assert.equal(quotaRecheckInFlight([{ type: "workflow.resume" }], false), false, "another command does not block it");
});

test("state: resumed: the hub's ack says resumed, and the outcome reads Resumed", () => {
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: { resumed: true, quota_wait: null }, error: null }, NOW), {
		kind: "resumed",
		text: "Resumed",
	});
});

test("state: still waiting: the outcome reads Still waiting with the copilot wait's new next check, counted from now", () => {
	const copilotNext = {
		runner: "copilot",
		reason: "premium_requests 96% used",
		next_check_at: at(600),
	};
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: { resumed: false, quota_wait: copilotNext }, error: null }, NOW), {
		kind: "still_waiting",
		text: "Still waiting · next check in 10m 00s",
	});
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: { resumed: false, quota_wait: { next_check_at: at(-30) } }, error: null }, NOW), {
		kind: "still_waiting",
		text: "Still waiting · next check 30s ago",
	});
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: { resumed: false, quota_wait: null }, error: null }, NOW), {
		kind: "still_waiting",
		text: "Still waiting",
	});
});

test("state: no_quota_wait: the outcome says the wait has cleared, and the view is refreshed once", () => {
	assert.deepEqual(
		quotaRecheckOutcome({ status: "failed", result: null, error: { code: "no_quota_wait", message: "The workflow has no quota wait to recheck." } }, NOW),
		{ kind: "no_quota_wait", text: "No quota wait to recheck — it has already cleared." },
	);
	const remote = panelSource();
	assert.match(remote, /const noWaitCommandId = recheckOutcome\?\.kind === "no_quota_wait" \? \(recheck\?\.commandId \?\? null\) : null;/);
	assert.match(remote, /useEffect\(\(\) => \{\s*if \(noWaitCommandId\) onRefresh\(\);\s*\}, \[noWaitCommandId\]\);/, "the refresh runs when the no_quota_wait command changes");
});

test("state: failed: the hub's error, or a failed ack with none, reads as Recheck failed; a refused send shows the hub's reason", () => {
	assert.deepEqual(quotaRecheckOutcome({ status: "failed", result: null, error: { code: "boom", message: "the hub restarted" } }, NOW), {
		kind: "failed",
		text: "Recheck failed: the hub restarted",
	});
	assert.deepEqual(quotaRecheckOutcome({ status: "failed", result: null, error: null }, NOW), { kind: "failed", text: "Recheck failed." });
	const remote = panelSource();
	assert.match(remote, /setRecheckError\(\{ remoteId: selected\.id, message: res\.errors\[0\]\?\.message \?\? "The recheck was refused\." \}\);/);
	assert.match(remote, /\{recheckErrorHere \? <span className="err">\{recheckErrorHere\}<\/span> : null\}/);
});

test("state: applied: an ack with neither a result nor an error reads as applied on the client", () => {
	assert.deepEqual(quotaRecheckOutcome({ status: "acked", result: null, error: null }, NOW), {
		kind: "applied",
		text: "Recheck applied on the client.",
	});
});

test("the recheck is sent like workflow.resume: the same endpoint and remote workflow, and the same step_keys payload", () => {
	const remote = panelSource();
	const send = remote.slice(remote.indexOf("const sendRecheck = useCallback"), remote.indexOf("const noWaitCommandId"));
	assert.match(send, /enqueueRemoteCommand\(selected\.id, \{ type: QUOTA_RECHECK_COMMAND, payload: runPayload\(\) \}\)/);
	const run = remote.slice(remote.indexOf("const runCommand = useCallback("), remote.indexOf("const onDelete"));
	assert.match(run, /enqueueRemoteCommand\(selected\.id, \{ type, payload \}\)/, "resume and the other run commands use the same helper and addressing");
	assert.match(remote, /const runPayload = useCallback\(\(\) => \(\{ step_keys: selectedStepKeysList \}\), \[selectedStepKeysList\]\);/);
	assert.match(remote, /onClick=\{\(\) => void runCommand\(`workflow\.\$\{runAction\}`, runPayload\(\)\)\}/, "workflow.resume sends the step_keys payload");
	assert.doesNotMatch(send, /payload: \{\}/, "the recheck no longer sends an empty payload");
});

test("the recheck is one command per workflow: a second send is blocked while one is in flight", () => {
	const remote = panelSource();
	assert.match(remote, /const recheckBlocked = quotaRecheckInFlight\(pendingCommands, recheckSending\) \|\| recheckOutcome\?\.kind === "pending";/);
	assert.match(remote, /if \(!selected \|\| recheckBlocked\) return;/);
	assert.match(remote, /disabled=\{recheckBlocked\}/);
});
