/**
 * The quota wait on the read side (contract row S6): every workflow object carries
 * `quotaWait`, derived per owner and workflow from the newer of the latest
 * `workflow.quota_wait` event and the latest plan's `quota_wait`; `quota_wait` is an
 * active status; and a Target's failed milestone whose workflow waits for quota reads
 * `running`. Fixtures only, no network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-wait-read-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "ab".repeat(32);
delete process.env.TARGET_SECRETS_KEY_PREVIOUS;

const db = await import("../db.mjs");
const { ACTIVE_WORKFLOW_STATUSES, isActiveWorkflowStatus, isWorkingWorkflowStatus } = await import("../ui/src/lib/workflowStatus.ts");

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const INSTANCE = "inst-quota";
const ADA = { id: "dev-ada", ownerUserId: "owner-ada" };
const BOB = { id: "dev-bob", ownerUserId: "owner-bob" };

let sequence = 0;
/** Stores one event through the ingest path, received `secondsAgo` before NOW. */
function store(kind, data, { secondsAgo = 0, device = ADA, workflowId = null, id = `qw-${++sequence}` } = {}) {
	const event = { id, kind, workflow_id: workflowId, created_at: at(secondsAgo), data };
	const outcome = db.insertEvent(device?.id ?? INSTANCE, "0.3.0", event, at(secondsAgo), device);
	assert.equal(outcome, "inserted", kind);
}

const WINDOW = { kind: "five_hour", scope: "account", used_percent: 95, resets_at: "2026-12-20T17:00:00.000Z" };

/** A `workflow.quota_wait` payload (S1) as the hub sends it, with overrides. */
const wait = (over = {}) => ({
	state: "waiting",
	outcome: null,
	runner: "claude",
	model: "claude-haiku-5-5",
	step_id: "step-1",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "five_hour 95% used",
	threshold_percent: 90,
	blocking_windows: [WINDOW],
	since: at(60),
	next_check_at: at(-120),
	last_check_at: at(60),
	checks: 1,
	paused_by_operator: false,
	...over,
});

/**
 * The same wait in the S6 camelCase shape. The payload of `wait()` is the shape of a hub that predates the
 * K3 fields, so its harness and effective threshold are unknown (null).
 */
const view = (over = {}) => ({
	runner: "claude",
	model: "claude-haiku-5-5",
	stepId: "step-1",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "five_hour 95% used",
	thresholdPercent: 90,
	harness: null,
	effectiveThreshold: null,
	blockingWindows: [{ kind: "five_hour", scope: "account", usedPercent: 95, resetsAt: "2026-12-20T17:00:00.000Z" }],
	since: at(60),
	nextCheckAt: at(-120),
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

/** The workflow row of `workflowId` in `ownerUserId`'s list, or undefined. */
function rowOf(workflowId, ownerUserId) {
	return db.listWorkflows({ ownerUserId }).workflows.find((w) => w.workflowId === workflowId);
}

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
});

after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("a wait starts, changes and clears through the events (S1): the list and the detail follow", () => {
	const W = "wf-life";
	store("workflow.created", { name: "Life" }, { workflowId: W, secondsAgo: 300 });
	store("workflow.status_changed", { from: "running", to: "quota_wait" }, { workflowId: W, secondsAgo: 50 });
	store("workflow.quota_wait", wait(), { workflowId: W, secondsAgo: 40 });

	let row = rowOf(W, ADA.ownerUserId);
	assert.equal(row.status, "quota_wait");
	assert.deepEqual(row.quotaWait, view());
	assert.deepEqual(db.workflowDetail(W, { ownerUserId: ADA.ownerUserId }).workflow.quotaWait, view());

	const weekly = { kind: "weekly", scope: "account", used_percent: 91, resets_at: "2026-12-23T00:00:00.000Z" };
	store("workflow.quota_wait", wait({ checks: 2, last_check_at: at(20), reason: "weekly 91% used", blocking_windows: [weekly] }), {
		workflowId: W,
		secondsAgo: 20,
	});
	assert.deepEqual(
		rowOf(W, ADA.ownerUserId).quotaWait,
		view({
			checks: 2,
			lastCheckAt: at(20),
			reason: "weekly 91% used",
			blockingWindows: [{ kind: "weekly", scope: "account", usedPercent: 91, resetsAt: "2026-12-23T00:00:00.000Z" }],
		}),
	);

	store("workflow.quota_wait", { ...wait(), state: "cleared", outcome: "resumed" }, { workflowId: W, secondsAgo: 10 });
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait, null);

	store("workflow.status_changed", { from: "quota_wait", to: "running" }, { workflowId: W, secondsAgo: 5 });
	row = rowOf(W, ADA.ownerUserId);
	assert.equal(row.status, "running");
	assert.equal(row.quotaWait, null);
});

test("a plan's quota_wait alone sets the wait; a later plan with null clears it", () => {
	const W = "wf-plan-only";
	store("workflow.plan", plan("Plan only", "quota_wait", wait()), { workflowId: W, secondsAgo: 30 });
	assert.equal(rowOf(W, ADA.ownerUserId).status, "quota_wait");
	assert.deepEqual(rowOf(W, ADA.ownerUserId).quotaWait, view());

	store("workflow.plan", plan("Plan only", "running", null), { workflowId: W, secondsAgo: 10 });
	assert.equal(rowOf(W, ADA.ownerUserId).status, "running");
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait, null);
});

test("the newer of the event and the plan wins, in both orders", () => {
	const eventNewer = "wf-event-newer";
	store("workflow.plan", plan("Event newer", "quota_wait", wait({ checks: 1 })), { workflowId: eventNewer, secondsAgo: 40 });
	store("workflow.quota_wait", wait({ checks: 2 }), { workflowId: eventNewer, secondsAgo: 10 });
	assert.equal(rowOf(eventNewer, ADA.ownerUserId).quotaWait.checks, 2);

	const planNewer = "wf-plan-newer";
	store("workflow.quota_wait", wait({ checks: 1 }), { workflowId: planNewer, secondsAgo: 40 });
	store("workflow.plan", plan("Plan newer", "quota_wait", wait({ checks: 3 })), { workflowId: planNewer, secondsAgo: 10 });
	assert.equal(rowOf(planNewer, ADA.ownerUserId).quotaWait.checks, 3);

	const clearedNewer = "wf-cleared-newer";
	store("workflow.plan", plan("Cleared newer", "quota_wait", wait()), { workflowId: clearedNewer, secondsAgo: 40 });
	store("workflow.quota_wait", { ...wait(), state: "cleared", outcome: "cancelled" }, { workflowId: clearedNewer, secondsAgo: 10 });
	assert.equal(rowOf(clearedNewer, ADA.ownerUserId).quotaWait, null);
});

test("a plan from a hub that predates the field has no key and does not count", () => {
	const W = "wf-old-hub";
	store("workflow.quota_wait", wait({ checks: 4 }), { workflowId: W, secondsAgo: 40 });
	store("workflow.plan", plan("Old hub", "waiting", undefined), { workflowId: W, secondsAgo: 10 });
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait.checks, 4);
});

test("a wait is read per owner: another owner's events and plans never show", () => {
	const W = "wf-owners";
	store("workflow.quota_wait", wait({ checks: 1 }), { device: ADA, workflowId: W, secondsAgo: 40 });
	store("workflow.quota_wait", { ...wait(), state: "cleared", outcome: "cancelled" }, { device: BOB, workflowId: W, secondsAgo: 30 });
	store("workflow.plan", plan("Bob's", "quota_wait", wait({ checks: 9 })), { device: BOB, workflowId: W, secondsAgo: 5 });

	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait.checks, 1);
	assert.ok(rowOf(W, BOB.ownerUserId), "Bob has rows of the workflow");
	assert.equal(rowOf(W, BOB.ownerUserId).quotaWait.checks, 9);
});

test("the view maps the payload to S6's camelCase fields, with the window fields and the defaults", () => {
	assert.deepEqual(db.quotaWaitView(wait()), view());
	assert.equal(db.quotaWaitView({ ...wait(), state: "cleared" }), null);
	assert.equal(db.quotaWaitView(null), null);
	assert.deepEqual(db.quotaWaitView({ state: "waiting", blocking_windows: [{ kind: "weekly", used_percent: "91" }, null] }), {
		runner: null,
		model: null,
		stepId: null,
		operation: { kind: null, phase: null, manual: false, branch: null },
		reason: null,
		thresholdPercent: null,
		harness: null,
		effectiveThreshold: null,
		blockingWindows: [{ kind: "weekly", scope: null, usedPercent: null, resetsAt: null }],
		since: null,
		nextCheckAt: null,
		lastCheckAt: null,
		checks: 0,
		pausedByOperator: false,
	});
	assert.equal(db.quotaWaitView(wait({ paused_by_operator: true })).pausedByOperator, true);
});

/** A sync client of `ownerUserId` (null: a registration from before device links), with one remote workflow. */
function remoteOf(clientId, ownerUserId, remoteId, localId) {
	db.upsertClient({ id: clientId, name: clientId, tokenHash: `hash-${clientId}`, ownerUserId });
	db.createRemoteWorkflow({ id: remoteId, clientId, name: remoteId, sandbox: "docker" });
	if (localId) db.updateRemoteWorkflowLocalId({ remoteId, clientId, localId });
	return db.getRemoteWorkflowById(remoteId);
}

test("a remote workflow reads the wait of its hub workflow id, in its client owner's scope", () => {
	const W = "wf-remote-shared";
	// Two owners' hubs report the same hub workflow id: each remote workflow reads its own owner's wait.
	store("workflow.quota_wait", wait({ checks: 1 }), { device: ADA, workflowId: W, secondsAgo: 40 });
	store("workflow.quota_wait", wait({ checks: 9 }), { device: BOB, workflowId: W, secondsAgo: 30 });
	const adaRemote = remoteOf("cli-ada", ADA.ownerUserId, "rw-ada", W);
	const bobRemote = remoteOf("cli-bob", BOB.ownerUserId, "rw-bob", W);
	const waits = db.remoteQuotaWaits([adaRemote, bobRemote]);
	assert.deepEqual(waits.get("rw-ada"), view({ checks: 1 }));
	assert.deepEqual(waits.get("rw-bob"), view({ checks: 9 }));
});

test("a remote workflow of a client with no owner reads the unowned rows only, and one without a hub id reads nothing", () => {
	const W = "wf-remote-unowned";
	store("workflow.quota_wait", wait({ checks: 4 }), { device: null, workflowId: W, secondsAgo: 40 });
	const legacy = remoteOf("cli-legacy", null, "rw-legacy", W);
	const owned = remoteOf("cli-ada-2", ADA.ownerUserId, "rw-ada-2", W);
	const noHubId = remoteOf("cli-ada-3", ADA.ownerUserId, "rw-no-hub-id", null);
	const waits = db.remoteQuotaWaits([legacy, owned, noHubId]);
	assert.equal(waits.get("rw-legacy").checks, 4, "the unowned client reads the unowned wait");
	assert.equal(waits.get("rw-ada-2") ?? null, null, "an owned client does not read the unowned wait");
	assert.equal(waits.has("rw-no-hub-id"), false);
	assert.equal(db.remoteQuotaWaits([]).size, 0);
});

test("the names list and a Target's milestone workflows carry the wait, per owner", () => {
	const W = "wf-names-owners";
	store("workflow.plan", plan("Named", "quota_wait", wait({ checks: 2 })), { device: ADA, workflowId: W, secondsAgo: 30 });
	const adaNames = db.listWorkflowNames({ ownerUserId: ADA.ownerUserId }).find((w) => w.workflowId === W);
	assert.deepEqual(adaNames.quotaWait, view({ checks: 2 }));
	assert.equal(db.listWorkflowNames({ ownerUserId: BOB.ownerUserId }).find((w) => w.workflowId === W), undefined);
	assert.deepEqual(db.listWorkflowNames({ ownerUserId: null }).find((w) => w.workflowId === W).quotaWait, view({ checks: 2 }));
});

test("quota_wait is an active status, and not a working one", () => {
	assert.ok(ACTIVE_WORKFLOW_STATUSES.includes("quota_wait"));
	assert.equal(isActiveWorkflowStatus("quota_wait"), true);
	assert.equal(isWorkingWorkflowStatus("quota_wait"), false);
	assert.equal(isActiveWorkflowStatus("completed"), false);

	const W = "wf-active";
	store("workflow.status_changed", { from: "running", to: "quota_wait" }, { workflowId: W, secondsAgo: 10 });
	assert.equal(isActiveWorkflowStatus(rowOf(W, ADA.ownerUserId).status), true);
});

/** A milestone in a `target.snapshot` (docs/targets.md shape). */
const milestone = (position, status, workflowIds) => ({
	milestone_id: `m-${position}`,
	position,
	title: `Milestone ${position}`,
	status,
	created_by: "planner",
	workflow_ids: workflowIds,
});

test("a failed milestone whose workflow waits for quota reads running; the others keep their status", () => {
	const T = "tgt-quota";
	store("workflow.plan", plan("Waiting", "quota_wait", wait()), { workflowId: "wf-tq-1", secondsAgo: 30 });
	store("workflow.status_changed", { from: "running", to: "failed" }, { workflowId: "wf-tq-2", secondsAgo: 30 });
	store(
		"target.snapshot",
		{
			target_id: T,
			name: "Quota target",
			status: "active",
			planner_paused: false,
			planner_workflow_id: null,
			milestones: [milestone(1, "failed", ["wf-tq-1"]), milestone(2, "failed", ["wf-tq-2"]), milestone(3, "done", [])],
		},
		{ secondsAgo: 20 },
	);

	const listed = db.listTargets({ ownerUserId: ADA.ownerUserId }).find((t) => t.targetId === T);
	assert.deepEqual(
		listed.milestones.map((m) => m.status),
		["running", "failed", "done"],
	);
	assert.deepEqual(listed.current, { position: 1, title: "Milestone 1" });

	const detail = db.targetDetail(T, { ownerUserId: ADA.ownerUserId });
	assert.deepEqual(
		detail.milestones.map((m) => m.status),
		["running", "failed", "done"],
	);
	assert.equal(detail.milestones[0].workflows[0].status, "quota_wait");
	assert.equal(detail.milestones[1].workflows[0].status, "failed");
	// The milestones' workflows carry their wait too, per owner (contract row S6).
	assert.deepEqual(detail.milestones[0].workflows[0].quotaWait, view());
	assert.equal(detail.milestones[1].workflows[0].quotaWait, null);
	assert.equal(db.targetDetail(T, { ownerUserId: BOB.ownerUserId }), null, "another owner does not see the Target");
});

test("a delayed copy of an older wait does not outrank a newer clear: the event time decides, not the receipt", () => {
	const W = "wf-late-receipt";
	// The clear happened 10 s ago and arrived 10 s ago. The wait happened 40 s ago but arrived only 1 s ago.
	db.insertEvent(
		ADA.id,
		"0.3.0",
		{ id: "late-cleared", kind: "workflow.quota_wait", workflow_id: W, created_at: at(10), data: { ...wait(), state: "cleared", outcome: "resumed" } },
		at(10),
		ADA,
	);
	db.insertEvent(
		ADA.id,
		"0.3.0",
		{ id: "late-waiting", kind: "workflow.quota_wait", workflow_id: W, created_at: at(40), data: wait({ checks: 5 }) },
		at(1),
		ADA,
	);
	assert.ok(rowOf(W, ADA.ownerUserId), "the workflow is listed");
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait, null);
});

test("an instance's list reads that instance's wait, even when another instance reports the same workflow id", () => {
	const W = "wf-shared-instance";
	store("workflow.quota_wait", wait({ checks: 1 }), { device: ADA, workflowId: W, secondsAgo: 40 });
	store("workflow.quota_wait", wait({ checks: 9 }), { device: BOB, workflowId: W, secondsAgo: 30 });
	const adaRows = db.listWorkflows({ instanceId: ADA.id }).workflows.filter((w) => w.workflowId === W);
	assert.equal(adaRows.length, 1);
	assert.equal(adaRows[0].quotaWait.checks, 1);
	const bobRows = db.listWorkflows({ instanceId: BOB.id }).workflows.filter((w) => w.workflowId === W);
	assert.equal(bobRows.length, 1);
	assert.equal(bobRows[0].quotaWait.checks, 9);
});
