/**
 * The newest recheck answer as a source of the quota wait (contract row K2, read by quotaWaitReader):
 * the answer counts for the owner of its client only, and, for an instance's own rows, only when the
 * answer's client is that instance's device. Database-level fixtures: two clients of one owner, each
 * with a remote workflow linked to the same hub workflow, and two hub instances on their devices.
 * No network, no real account.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-answer-scope-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "fe".repeat(32);
delete process.env.TARGET_SECRETS_KEY_PREVIOUS;

const db = await import("../db.mjs");

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const OWNER = "owner-answer-x";
const OTHER_OWNER = "owner-answer-other";
const WORKFLOW = "wf-answer-shared";

/** A hub wait as the hub sends it (snake_case, the K3 fields included), with overrides. */
const wait = (over = {}) => ({
	state: "waiting",
	outcome: null,
	runner: "claude",
	model: "claude-fixture-model",
	step_id: "step-1",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "five_hour 95% used",
	threshold_percent: 90,
	effective_threshold: 90,
	harness: "claude",
	blocking_windows: [{ kind: "five_hour", scope: "account", used_percent: 95, resets_at: at(-3600) }],
	since: at(600),
	next_check_at: at(-120),
	last_check_at: at(300),
	checks: 1,
	paused_by_operator: false,
	...over,
});

let seq = 0;
/** Stores one event of `kind` for the workflow, from `instanceId` on `device` (the ingest path's shape). */
function store(kind, data, { instanceId, device, secondsAgo, workflowId = WORKFLOW }) {
	const event = { id: `ans-${++seq}`, kind, workflow_id: workflowId, created_at: at(secondsAgo), data };
	const outcome = db.insertEvent(instanceId, "0.3.0", event, at(secondsAgo), device);
	assert.equal(outcome, "inserted", kind);
}

/** The newest answer of a recheck from `clientId`'s remote `remoteId`: still waiting with `quota_wait`. */
function answer(clientId, remoteId, quotaWait, ackedSecondsAgo = 5) {
	const cmd = db.enqueueCommand({ clientId, remoteId, type: "workflow.quota_recheck", payload: {} });
	const commandId = typeof cmd === "string" ? cmd : cmd.id;
	const acked = db.ackCommand({
		commandId,
		clientId,
		status: "acked",
		ackedAt: at(ackedSecondsAgo),
		result: { resumed: false, quota_wait: quotaWait },
	});
	assert.equal(acked.ok, true);
}

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
	db.upsertClient({ id: "cl-answer-a", name: "Hub A", tokenHash: "h-a", ownerUserId: OWNER, deviceId: "dev-answer-a" });
	db.upsertClient({ id: "cl-answer-b", name: "Hub B", tokenHash: "h-b", ownerUserId: OWNER, deviceId: "dev-answer-b" });
	db.upsertClient({ id: "cl-answer-c", name: "Hub C", tokenHash: "h-c", ownerUserId: OTHER_OWNER, deviceId: "dev-answer-c" });
	db.createRemoteWorkflow({ id: "rw-answer-a", clientId: "cl-answer-a", name: "A", sandbox: "docker" });
	db.createRemoteWorkflow({ id: "rw-answer-b", clientId: "cl-answer-b", name: "B", sandbox: "docker" });
	db.createRemoteWorkflow({ id: "rw-answer-c", clientId: "cl-answer-c", name: "C", sandbox: "docker" });
	db.updateRemoteWorkflowLocalId({ remoteId: "rw-answer-a", clientId: "cl-answer-a", localId: WORKFLOW });
	db.updateRemoteWorkflowLocalId({ remoteId: "rw-answer-b", clientId: "cl-answer-b", localId: WORKFLOW });
	db.updateRemoteWorkflowLocalId({ remoteId: "rw-answer-c", clientId: "cl-answer-c", localId: WORKFLOW });
	// Hub instances, each on the device of its own client.
	db.upsertInstance({ instance_id: "inst-answer-a", version: "0.3.0" }, at(900), { id: "dev-answer-a", ownerUserId: OWNER });
	db.upsertInstance({ instance_id: "inst-answer-b", version: "0.3.0" }, at(900), { id: "dev-answer-b", ownerUserId: OWNER });
	// The hub's own wait, from instance A's device (an older event than the answer).
	store("workflow.created", { name: "Shared" }, { instanceId: "inst-answer-a", device: { id: "dev-answer-a", ownerUserId: OWNER }, secondsAgo: 900 });
	store("workflow.quota_wait", wait(), { instanceId: "inst-answer-a", device: { id: "dev-answer-a", ownerUserId: OWNER }, secondsAgo: 600 });
	// Instance B reports the same hub workflow from its own device.
	store("workflow.created", { name: "Shared" }, { instanceId: "inst-answer-b", device: { id: "dev-answer-b", ownerUserId: OWNER }, secondsAgo: 900 });
});

after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("an answer counts for its owner: the owner's remote reads the answer's wait, another owner's remote reads nothing of it", () => {
	answer("cl-answer-a", "rw-answer-a", wait({ harness: "codex", effective_threshold: 85, threshold_percent: 85, runner: "codex", last_check_at: at(5) }));

	const own = db.remoteQuotaWaits([db.getRemoteWorkflowById("rw-answer-a")]).get("rw-answer-a");
	assert.equal(own.harness, "codex", "the owner reads the newer answer");
	assert.equal(own.effectiveThreshold, 85);

	// Hub C belongs to another owner, linked to the same hub workflow id: it reads only its own owner's rows.
	const other = db.remoteQuotaWaits([db.getRemoteWorkflowById("rw-answer-c")]).get("rw-answer-c");
	assert.equal(other, null, "an answer of another owner's client is not read");
});

test("the answer is read only for the instance whose device is the answer's client", () => {
	// A list filtered to one instance reads that instance's wait, as the other sources do.
	const rowOfInstance = (instanceId) =>
		db.listWorkflows({ ownerUserId: OWNER, instanceId }).workflows.find((w) => w.workflowId === WORKFLOW);

	const ofA = rowOfInstance("inst-answer-a");
	assert.ok(ofA, "instance A has the workflow");
	assert.equal(ofA.quotaWait.harness, "codex", "instance A's device is client A: the answer is its wait");
	assert.equal(ofA.quotaWait.effectiveThreshold, 85);

	const ofB = rowOfInstance("inst-answer-b");
	assert.ok(ofB, "instance B has the workflow too");
	assert.equal(ofB.quotaWait, null, "instance B's device is client B, which has no answer: client A's answer is not its wait");
});

test("a cleared answer is not a source: the server's ack time never outranks the hub's newer wait", () => {
	// The hub reports a wait at 10 s ago, on the hub's clock. The server acks a resumed answer at 5 s ago, on its
	// own clock, with no wait. The answer carries no hub time, so it says nothing: the hub's wait stands.
	const W_RACE = "wf-answer-clear-race";
	// A remote of its own: an answer attaches to a remote through its current local id, so no other test's remote is re-linked.
	db.createRemoteWorkflow({ id: "rw-answer-race", clientId: "cl-answer-b", name: "race", sandbox: "docker" });
	db.updateRemoteWorkflowLocalId({ remoteId: "rw-answer-race", clientId: "cl-answer-b", localId: W_RACE });
	const remote = db.getRemoteWorkflowById("rw-answer-race");
	store("workflow.quota_wait", wait({ harness: "claude", effective_threshold: 90, threshold_percent: 90, last_check_at: at(10) }), {
		instanceId: "inst-answer-b",
		device: { id: "dev-answer-b", ownerUserId: OWNER },
		secondsAgo: 10,
		workflowId: W_RACE,
	});
	answer("cl-answer-b", "rw-answer-race", null, 5);
	const shown = db.remoteQuotaWaits([remote]).get("rw-answer-race");
	assert.ok(shown, "the hub's wait still shows after a later-acked clear answer");
	assert.equal(shown.harness, "claude");
	assert.equal(shown.effectiveThreshold, 90);
});

test("a still-waiting answer without the hub's check time is not timed by the server's clock", () => {
	const W_NOTIME = "wf-answer-no-check-time";
	db.createRemoteWorkflow({ id: "rw-answer-notime", clientId: "cl-answer-b", name: "notime", sandbox: "docker" });
	db.updateRemoteWorkflowLocalId({ remoteId: "rw-answer-notime", clientId: "cl-answer-b", localId: W_NOTIME });
	const remote = db.getRemoteWorkflowById("rw-answer-notime");
	store("workflow.quota_wait", wait({ harness: "claude", effective_threshold: 90, threshold_percent: 90, last_check_at: at(30) }), {
		instanceId: "inst-answer-b",
		device: { id: "dev-answer-b", ownerUserId: OWNER },
		secondsAgo: 30,
		workflowId: W_NOTIME,
	});
	// The answer says the wait is still there, with a new harness, but no check time: the server must not time it by
	// its own ack, which is later than the hub's event.
	const { last_check_at: _omitted, ...noCheckTime } = wait({ harness: "copilot", effective_threshold: 80, threshold_percent: 80 });
	answer("cl-answer-b", "rw-answer-notime", noCheckTime, 5);
	const shown = db.remoteQuotaWaits([remote]).get("rw-answer-notime");
	assert.equal(shown.harness, "claude", "the hub's event stands; the answer without a check time does not count");
	assert.equal(shown.effectiveThreshold, 90);
});

test("a newer event outranks an older answer, and a newer answer outranks an older event", () => {
	// Client B's remote is linked to a workflow of its own, so only its events and answers count for it.
	const W_B = "wf-answer-b-only";
	db.updateRemoteWorkflowLocalId({ remoteId: "rw-answer-b", clientId: "cl-answer-b", localId: W_B });
	const remote = db.getRemoteWorkflowById("rw-answer-b");
	const deviceB = { id: "dev-answer-b", ownerUserId: OWNER };

	store("workflow.quota_wait", wait({ harness: "claude", effective_threshold: 90, threshold_percent: 90 }), {
		instanceId: "inst-answer-b",
		device: deviceB,
		secondsAgo: 300,
		workflowId: W_B,
	});
	assert.equal(db.remoteQuotaWaits([remote]).get("rw-answer-b").harness, "claude");

	// An answer at 2 minutes ago is newer than the event at 5 minutes ago: it wins.
	answer("cl-answer-b", "rw-answer-b", wait({ harness: "copilot", effective_threshold: 80, threshold_percent: 80, last_check_at: at(120) }), 120);
	const newerAnswer = db.remoteQuotaWaits([remote]).get("rw-answer-b");
	assert.equal(newerAnswer.harness, "copilot", "the newer answer outranks the older event");
	assert.equal(newerAnswer.effectiveThreshold, 80);

	// A hub event at 1 minute ago is newer than the answer: it wins.
	store("workflow.quota_wait", wait({ harness: "claude", effective_threshold: 90, threshold_percent: 90, last_check_at: at(60) }), {
		instanceId: "inst-answer-b",
		device: deviceB,
		secondsAgo: 60,
		workflowId: W_B,
	});
	const newerEvent = db.remoteQuotaWaits([remote]).get("rw-answer-b");
	assert.equal(newerEvent.harness, "claude", "the newer event outranks the older answer");
	assert.equal(newerEvent.effectiveThreshold, 90);
});
