/**
 * The quota wait on the read side for GitHub Copilot (milestone 5, contract rows S1, S2, K2): a copilot
 * wait from the `workflow.quota_wait` events and from a plan's `quota_wait` reads with the same fields the
 * hub sends (nothing added, nothing dropped); its windows keep the kind the hub names (premium_requests or
 * ai_credits, never five_hour or weekly); an `invalid_reset` wait reads as waiting with its bounded next
 * check; a failed Target milestone whose workflow waits on a copilot wait reads running; and a remote
 * workflow held for a copilot wait reads quota_wait (paused when the operator paused it). Fixtures only,
 * no network, no real account.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-wait-copilot-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "cd".repeat(32);
delete process.env.TARGET_SECRETS_KEY_PREVIOUS;

const db = await import("../db.mjs");
const { isActiveWorkflowStatus } = await import("../ui/src/lib/workflowStatus.ts");

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const ADA = { id: "dev-copilot-ada", ownerUserId: "owner-copilot-ada" };
const INSTANCE = "inst-copilot";

/** The fields of contract row S6 plus K3's harness and effectiveThreshold (the dashboard's camelCase shape), and nothing else. */
const S6_KEYS = [
	"blockingWindows",
	"checks",
	"effectiveThreshold",
	"harness",
	"lastCheckAt",
	"model",
	"nextCheckAt",
	"operation",
	"pausedByOperator",
	"reason",
	"runner",
	"since",
	"stepId",
	"thresholdPercent",
].sort();

let sequence = 0;
/** Stores one event through the ingest path, received `secondsAgo` before NOW. */
function store(kind, data, { secondsAgo = 0, device = ADA, workflowId = null, id = `cp-${++sequence}` } = {}) {
	const event = { id, kind, workflow_id: workflowId, created_at: at(secondsAgo), data };
	const outcome = db.insertEvent(device?.id ?? INSTANCE, "0.3.0", event, at(secondsAgo), device);
	assert.equal(outcome, "inserted", kind);
}

/**
 * A copilot `workflow.quota_wait` payload (S1, snake_case) as the hub sends it. The default is a monthly
 * premium-requests window over the threshold, with a reset time. Overrides replace fields.
 */
const copilotWait = (over = {}) => ({
	state: "waiting",
	outcome: null,
	runner: "copilot",
	model: "copilot-fixture-model",
	step_id: "step-copilot",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "premium_requests 96% used",
	threshold_percent: 90,
	blocking_windows: [{ kind: "premium_requests", scope: "account", used_percent: 96, resets_at: "2027-01-01T00:00:00.000Z" }],
	since: at(60),
	next_check_at: at(-240),
	last_check_at: at(60),
	checks: 1,
	paused_by_operator: false,
	...over,
});

/**
 * The same copilot wait in the S6 camelCase shape, with overrides. `copilotWait()` is the shape of a hub that
 * predates the K3 fields, so its harness and effective threshold are unknown (null).
 */
const copilotView = (over = {}) => ({
	runner: "copilot",
	model: "copilot-fixture-model",
	stepId: "step-copilot",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "premium_requests 96% used",
	thresholdPercent: 90,
	harness: null,
	effectiveThreshold: null,
	blockingWindows: [{ kind: "premium_requests", scope: "account", usedPercent: 96, resetsAt: "2027-01-01T00:00:00.000Z" }],
	since: at(60),
	nextCheckAt: at(-240),
	lastCheckAt: at(60),
	checks: 1,
	pausedByOperator: false,
	...over,
});

/** A `workflow.plan` snapshot (S2). The `quota_wait` key is present unless `quota` is undefined. */
const plan = (name, status, quota) => ({
	name,
	status,
	status_manual: false,
	recovery_model: null,
	steps: [],
	...(quota === undefined ? {} : { quota_wait: quota }),
});

/** A milestone in a `target.snapshot` (docs/targets.md shape). */
const milestone = (position, status, workflowIds) => ({
	milestone_id: `cp-m-${position}`,
	position,
	title: `Milestone ${position}`,
	status,
	created_by: "planner",
	workflow_ids: workflowIds,
});

/** The workflow row of `workflowId` in `ownerUserId`'s list, or undefined. */
function rowOf(workflowId, ownerUserId) {
	return db.listWorkflows({ ownerUserId }).workflows.find((w) => w.workflowId === workflowId);
}

/** A sync client of `ownerUserId`, with one remote workflow linked to the hub workflow `localId`. */
function remoteOf(clientId, ownerUserId, remoteId, localId) {
	db.upsertClient({ id: clientId, name: clientId, tokenHash: `hash-${clientId}`, ownerUserId });
	db.createRemoteWorkflow({ id: remoteId, clientId, name: remoteId, sandbox: "docker" });
	if (localId) db.updateRemoteWorkflowLocalId({ remoteId, clientId, localId });
	return db.getRemoteWorkflowById(remoteId);
}

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
});

after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("the view of a copilot wait carries exactly the S6 fields, and its window kinds are the hub's own", () => {
	const view = db.quotaWaitView(copilotWait());
	assert.deepEqual(view, copilotView());
	assert.deepEqual(Object.keys(view).sort(), S6_KEYS, "no field is added to or dropped from the hub's payload");

	const credits = db.quotaWaitView(
		copilotWait({ blocking_windows: [{ kind: "ai_credits", scope: null, used_percent: 91, resets_at: "2027-01-01T00:00:00.000Z" }] }),
	);
	assert.deepEqual(credits.blockingWindows, [{ kind: "ai_credits", scope: null, usedPercent: 91, resetsAt: "2027-01-01T00:00:00.000Z" }]);
	for (const w of [...view.blockingWindows, ...credits.blockingWindows]) {
		assert.notEqual(w.kind, "five_hour", "a Copilot window is never shown as a five-hour window");
		assert.notEqual(w.kind, "weekly", "a Copilot window is never shown as a weekly window");
	}
});

test("a copilot wait starts, changes and clears through the events: the list and the detail follow", () => {
	const W = "wf-copilot-life";
	store("workflow.created", { name: "Copilot life" }, { workflowId: W, secondsAgo: 300 });
	store("workflow.status_changed", { from: "running", to: "quota_wait" }, { workflowId: W, secondsAgo: 50 });
	store("workflow.quota_wait", copilotWait(), { workflowId: W, secondsAgo: 40 });

	let row = rowOf(W, ADA.ownerUserId);
	assert.equal(row.status, "quota_wait");
	assert.deepEqual(row.quotaWait, copilotView());
	assert.deepEqual(db.workflowDetail(W, { ownerUserId: ADA.ownerUserId }).workflow.quotaWait, copilotView());

	// A recheck that changed the wait: the window is now the AI-credits one, with one more check.
	store(
		"workflow.quota_wait",
		copilotWait({
			checks: 2,
			last_check_at: at(20),
			reason: "ai_credits 92% used",
			blocking_windows: [{ kind: "ai_credits", scope: "account", used_percent: 92, resets_at: "2027-01-01T00:00:00.000Z" }],
		}),
		{ workflowId: W, secondsAgo: 20 },
	);
	assert.deepEqual(
		rowOf(W, ADA.ownerUserId).quotaWait,
		copilotView({
			checks: 2,
			lastCheckAt: at(20),
			reason: "ai_credits 92% used",
			blockingWindows: [{ kind: "ai_credits", scope: "account", usedPercent: 92, resetsAt: "2027-01-01T00:00:00.000Z" }],
		}),
	);

	store("workflow.quota_wait", { ...copilotWait(), state: "cleared", outcome: "resumed" }, { workflowId: W, secondsAgo: 10 });
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait, null);

	store("workflow.status_changed", { from: "quota_wait", to: "running" }, { workflowId: W, secondsAgo: 5 });
	row = rowOf(W, ADA.ownerUserId);
	assert.equal(row.status, "running");
	assert.equal(row.quotaWait, null);
});

test("an invalid_reset copilot wait reads as waiting, with its bounded next check and no reset time", () => {
	const W = "wf-copilot-invalid-reset";
	// The hub could not read a reset time: the window has no resets_at. The next check is bounded: 11 min after
	// the last check (the last check is 60 s before NOW, the next one 600 s after NOW).
	store(
		"workflow.quota_wait",
		copilotWait({
			reason: "invalid_reset",
			blocking_windows: [{ kind: "premium_requests", scope: "account", used_percent: 96, resets_at: null }],
			last_check_at: at(60),
			next_check_at: at(-600),
			checks: 3,
		}),
		{ workflowId: W, secondsAgo: 30 },
	);
	const row = rowOf(W, ADA.ownerUserId);
	assert.ok(row, "the workflow is listed");
	assert.equal(row.quotaWait.reason, "invalid_reset");
	assert.equal(row.quotaWait.nextCheckAt, at(-600), "the next check is shown as the hub sent it");
	assert.equal(row.quotaWait.checks, 3);
	assert.deepEqual(row.quotaWait.blockingWindows, [{ kind: "premium_requests", scope: "account", usedPercent: 96, resetsAt: null }]);
	const bounded = Date.parse(row.quotaWait.nextCheckAt) - Date.parse(row.quotaWait.lastCheckAt);
	assert.ok(bounded > 0 && bounded <= 15 * 60 * 1000, `the next check is after the last one and within 15 minutes (${bounded} ms)`);
});

test("a plan snapshot's copilot wait reads with the same fields as the event; a later plan with null clears it", () => {
	const W = "wf-copilot-plan";
	store("workflow.plan", plan("Copilot plan", "quota_wait", copilotWait({ checks: 4 })), { workflowId: W, secondsAgo: 30 });
	assert.equal(rowOf(W, ADA.ownerUserId).status, "quota_wait");
	assert.deepEqual(rowOf(W, ADA.ownerUserId).quotaWait, copilotView({ checks: 4 }));
	assert.deepEqual(db.workflowDetail(W, { ownerUserId: ADA.ownerUserId }).workflow.quotaWait, copilotView({ checks: 4 }));

	store("workflow.plan", plan("Copilot plan", "running", null), { workflowId: W, secondsAgo: 10 });
	assert.equal(rowOf(W, ADA.ownerUserId).status, "running");
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait, null);
});

test("the newer of a copilot event and a copilot plan wins, whichever comes second", () => {
	const eventNewer = "wf-copilot-event-newer";
	store("workflow.plan", plan("Event newer", "quota_wait", copilotWait({ checks: 1 })), { workflowId: eventNewer, secondsAgo: 40 });
	store("workflow.quota_wait", copilotWait({ checks: 2, reason: "invalid_reset", blocking_windows: [{ kind: "ai_credits", scope: null, used_percent: 100, resets_at: null }] }), {
		workflowId: eventNewer,
		secondsAgo: 10,
	});
	const won = rowOf(eventNewer, ADA.ownerUserId).quotaWait;
	assert.equal(won.checks, 2);
	assert.equal(won.reason, "invalid_reset");
	assert.deepEqual(won.blockingWindows, [{ kind: "ai_credits", scope: null, usedPercent: 100, resetsAt: null }]);

	const planNewer = "wf-copilot-plan-newer";
	store("workflow.quota_wait", copilotWait({ checks: 1 }), { workflowId: planNewer, secondsAgo: 40 });
	store("workflow.plan", plan("Plan newer", "quota_wait", copilotWait({ checks: 5 })), { workflowId: planNewer, secondsAgo: 10 });
	assert.equal(rowOf(planNewer, ADA.ownerUserId).quotaWait.checks, 5);
});

test("a failed milestone whose copilot workflow waits (invalid_reset) reads running; a done milestone stays done", () => {
	const T = "tgt-copilot";
	store(
		"workflow.plan",
		plan("Copilot waiting", "quota_wait", copilotWait({ reason: "invalid_reset", blocking_windows: [{ kind: "premium_requests", scope: "account", used_percent: 96, resets_at: null }] })),
		{ workflowId: "wf-cp-held", secondsAgo: 30 },
	);
	store("workflow.status_changed", { from: "running", to: "failed" }, { workflowId: "wf-cp-broken", secondsAgo: 30 });
	store(
		"target.snapshot",
		{
			target_id: T,
			name: "Copilot target",
			status: "active",
			planner_paused: false,
			planner_workflow_id: null,
			milestones: [milestone(1, "failed", ["wf-cp-held"]), milestone(2, "failed", ["wf-cp-broken"]), milestone(3, "done", [])],
		},
		{ secondsAgo: 20 },
	);

	const listed = db.listTargets({ ownerUserId: ADA.ownerUserId }).find((t) => t.targetId === T);
	assert.deepEqual(
		listed.milestones.map((m) => m.status),
		["running", "failed", "done"],
		"the held copilot milestone is not failed; the broken one still is",
	);
	assert.deepEqual(listed.current, { position: 1, title: "Milestone 1" });

	const detail = db.targetDetail(T, { ownerUserId: ADA.ownerUserId });
	assert.deepEqual(
		detail.milestones.map((m) => m.status),
		["running", "failed", "done"],
	);
	assert.equal(detail.milestones[0].workflows[0].status, "quota_wait");
	assert.equal(detail.milestones[0].workflows[0].quotaWait.reason, "invalid_reset");
	assert.equal(detail.milestones[1].workflows[0].quotaWait, null);
});

test("a copilot wait on a running milestone changes nothing: the milestone keeps running and the workflow shows its wait", () => {
	const T = "tgt-copilot-running";
	store("workflow.plan", plan("Copilot running", "quota_wait", copilotWait({ checks: 6 })), { workflowId: "wf-cp-run", secondsAgo: 30 });
	store(
		"target.snapshot",
		{
			target_id: T,
			name: "Copilot running target",
			status: "active",
			planner_paused: false,
			planner_workflow_id: null,
			milestones: [milestone(1, "running", ["wf-cp-run"])],
		},
		{ secondsAgo: 20 },
	);
	const listed = db.listTargets({ ownerUserId: ADA.ownerUserId }).find((t) => t.targetId === T);
	assert.deepEqual(listed.milestones.map((m) => m.status), ["running"]);
	const detail = db.targetDetail(T, { ownerUserId: ADA.ownerUserId });
	assert.deepEqual(detail.milestones[0].workflows[0].quotaWait, copilotView({ checks: 6 }));
});

test("quota_wait stays an active status for a copilot workflow, and a remote copilot workflow reads quota_wait", () => {
	assert.equal(isActiveWorkflowStatus("quota_wait"), true);

	const W = "wf-copilot-remote";
	store("workflow.quota_wait", copilotWait({ checks: 2 }), { device: ADA, workflowId: W, secondsAgo: 40 });
	const rem = remoteOf("cli-copilot", ADA.ownerUserId, "rw-copilot", W);
	const view = db.remoteQuotaWaits([rem]).get("rw-copilot");
	assert.deepEqual(view, copilotView({ checks: 2 }));
	assert.equal(db.effectiveRemoteStatus(rem.status, view), "quota_wait", "held for quota, not paused");

	const pausedView = { ...view, pausedByOperator: true };
	assert.equal(db.effectiveRemoteStatus(rem.status, pausedView), "paused", "the operator paused the copilot wait");

	const cleared = remoteOf("cli-copilot-cleared", ADA.ownerUserId, "rw-copilot-cleared", "wf-copilot-cleared");
	assert.equal(db.effectiveRemoteStatus(cleared.status, db.remoteQuotaWaits([cleared]).get("rw-copilot-cleared") ?? null), cleared.status);
});
