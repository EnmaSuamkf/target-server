/**
 * Targets on the server (docs/targets.md): a Target is its newest `target.snapshot`.
 * Storage: one snapshot per Target, `target.removed` deletes it and keeps the log, the
 * boot backfill does the same for what an older build stored. Reads: the list, the
 * detail, the status filter, and totals that equal the workflows' own rows.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-targets-reads-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "ab".repeat(32);

const db = await import("../db.mjs");
const { createRetention } = await import("../retention.mjs");

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const INSTANCE = "inst-targets";
const ADA = { id: "dev-ada", ownerUserId: "owner-ada" };
const BOB = { id: "dev-bob", ownerUserId: "owner-bob" };
const d = () => db.open();

let sequence = 0;
/** Stores one event through the ingest path; the id is generated unless given. */
function store(kind, data, { secondsAgo = 0, device = null, workflowId = null, sessionId = null, id = `ev-${++sequence}`, instance = device?.id ?? INSTANCE } = {}) {
	const event = { id, kind, workflow_id: workflowId, session_id: sessionId, created_at: at(secondsAgo), data };
	return db.insertEvent(instance, "0.2.0", event, at(secondsAgo), device);
}

/** A row as an older build stored it: nothing is pruned on this path. */
function rawInsert(id, kind, data, secondsAgo, owner = null, instance = INSTANCE) {
	d()
		.prepare(
			`INSERT INTO events (id, instance_id, kind, workflow_id, session_id, version, created_at, received_at, data, device_id, owner_user_id)
			 VALUES (?, ?, ?, NULL, NULL, '0.2.0', ?, ?, ?, NULL, ?)`,
		)
		.run(id, instance, kind, at(secondsAgo), at(secondsAgo), JSON.stringify(data), owner);
}

const milestone = (position, status, extra = {}) => ({
	milestone_id: `ms-${position}`,
	position,
	title: `Milestone ${position}`,
	status,
	created_by: "planner",
	skipped: status === "skipped",
	workflow_ids: [],
	release: null,
	...extra,
});

const snapshot = (targetId, extra = {}) => ({
	target_id: targetId,
	name: `Name of ${targetId}`,
	status: "active",
	planner_paused: false,
	goal: "The goal",
	done_criteria: "The criteria",
	planner_workflow_id: null,
	release_tag_pattern: "v0.N.0",
	milestones: [],
	updated_at: at(0),
	...extra,
});

const storedIds = (kind, targetId) =>
	d()
		.prepare("SELECT id FROM events WHERE kind = ? AND json_extract(data, '$.target_id') = ? ORDER BY received_at, rowid")
		.all(kind, targetId)
		.map((r) => r.id);

/** A workflow with a plan and one priced session. */
function seedWorkflow(workflowId, { name, status, done, total, input, output, cost, secondsAgo = 100, device = null }) {
	const steps = Array.from({ length: total }, (_, i) => ({ step_id: `${workflowId}-${i}`, order_index: i, kind: "task", status: i < done ? "done" : "pending" }));
	store("workflow.created", { name, agent: "claude", sandbox: "host" }, { workflowId, secondsAgo: secondsAgo + 1, device });
	store("workflow.plan", { name, status, steps }, { workflowId, secondsAgo, device });
	store("usage.snapshot", { input_tokens: input, output_tokens: output, context_window: 200000, cost_usd: cost, agent: "claude" }, { workflowId, sessionId: `s-${workflowId}`, secondsAgo, device });
}

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
	db.upsertInstance({ instance_id: INSTANCE, version: "0.2.0", user: { display_name: "Ada" } }, at(0), null);
});
beforeEach(() => void d().exec("DELETE FROM events"));
after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

// --- Storage ------------------------------------------------------------------

test("only the newest target.snapshot of each Target is stored", () => {
	for (const [id, secondsAgo, name] of [["a1", 30, "First"], ["a2", 20, "Second"], ["a3", 10, "Third"]]) {
		assert.equal(store("target.snapshot", snapshot("t-a", { name }), { id, secondsAgo }), "inserted");
	}
	store("target.snapshot", snapshot("t-b"), { id: "b1", secondsAgo: 25 });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["a3"]);
	assert.deepEqual(storedIds("target.snapshot", "t-b"), ["b1"], "another Target's snapshot is not touched");
	assert.equal(db.targetDetail("t-a").name, "Third");
});

test("two snapshots of one flush share a received_at: the last one stored wins", () => {
	store("target.snapshot", snapshot("t-a", { name: "First" }), { id: "a1" });
	store("target.snapshot", snapshot("t-a", { name: "Second" }), { id: "a2" });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["a2"]);
});

test("a snapshot that names no Target is stored, deletes nothing and is not listed", () => {
	store("target.snapshot", snapshot("t-a"), { id: "a1" });
	assert.equal(store("target.snapshot", { name: "No id" }), "inserted");
	assert.equal(store("target.snapshot", snapshot("", {})), "inserted");
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["a1"]);
	assert.deepEqual(db.listTargets().map((t) => t.targetId), ["t-a"]);
});

test("target.removed deletes the Target's snapshots and keeps its log", () => {
	store("target.snapshot", snapshot("t-a"), { secondsAgo: 30 });
	store("target.snapshot", snapshot("t-b"), { id: "b1", secondsAgo: 30 });
	store("target.log", { target_id: "t-a", milestone_id: null, kind: "wake", message: "Woken", created_at: at(20) }, { id: "log-a" });
	assert.equal(store("target.removed", { target_id: "t-a" }), "inserted");
	assert.deepEqual(storedIds("target.snapshot", "t-a"), []);
	assert.deepEqual(storedIds("target.log", "t-a"), ["log-a"]);
	assert.deepEqual(storedIds("target.snapshot", "t-b"), ["b1"]);
	assert.equal(db.targetDetail("t-a"), null);
	assert.deepEqual(db.listTargets().map((t) => t.targetId), ["t-b"]);
});

test("a batch re-sent after its response was lost ends in the same state", () => {
	const batch = () => {
		store("target.snapshot", snapshot("t-a", { name: "First" }), { id: "a1" });
		store("target.snapshot", snapshot("t-a", { name: "Second" }), { id: "a2" });
		store("target.snapshot", snapshot("t-b"), { id: "b1" });
		store("target.removed", { target_id: "t-b" }, { id: "b-removed" });
	};
	batch();
	batch();
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["a2"]);
	assert.deepEqual(storedIds("target.snapshot", "t-b"), [], "the removed Target does not come back");
});

test("an event only replaces snapshots of its own owner, or of none", () => {
	store("target.snapshot", snapshot("t-a", { name: "Ada's" }), { id: "ada", device: ADA, secondsAgo: 30 });
	store("target.snapshot", snapshot("t-a", { name: "Bob's" }), { id: "bob", device: BOB, secondsAgo: 20 });
	store("target.snapshot", snapshot("t-a", { name: "Nobody's" }), { id: "token", secondsAgo: 10 });
	store("target.removed", { target_id: "t-a" }, { device: BOB });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["ada"], "Bob removed his own and the unowned one, not Ada's");

	// A hub that reported with a token and was linked later replaces what it had sent.
	store("target.snapshot", snapshot("t-c", { name: "Before linking" }), { id: "c-old", secondsAgo: 30 });
	store("target.snapshot", snapshot("t-c", { name: "After linking" }), { id: "c-new", device: ADA, secondsAgo: 20 });
	assert.deepEqual(storedIds("target.snapshot", "t-c"), ["c-new"]);
});

test("a sender with no owner replaces only the unowned snapshots of its own instance", () => {
	store("target.snapshot", snapshot("t-a", { name: "One's" }), { id: "one", instance: "inst-one", secondsAgo: 30 });
	store("target.snapshot", snapshot("t-a", { name: "Two's" }), { id: "two", instance: "inst-two", secondsAgo: 20 });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["one", "two"]);
	store("target.removed", { target_id: "t-a" }, { instance: "inst-two", secondsAgo: 10 });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["one"], "inst-two's removal leaves inst-one's snapshot");
	store("target.snapshot", snapshot("t-a", { name: "One's v2" }), { id: "one-2", instance: "inst-one" });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["one-2"]);
});

test("retention applies the same instance rule to unowned snapshots", async () => {
	rawInsert("one-old", "target.snapshot", snapshot("t-i"), 50, null, "inst-one");
	rawInsert("two-new", "target.snapshot", snapshot("t-i"), 40, null, "inst-two");
	rawInsert("two-removed", "target.removed", { target_id: "t-j" }, 30, null, "inst-two");
	rawInsert("one-j", "target.snapshot", snapshot("t-j"), 60, null, "inst-one");
	const result = await createRetention({ now: () => NOW, days: 30 }).runOnce({ backfill: true });
	assert.deepEqual(storedIds("target.snapshot", "t-i"), ["one-old", "two-new"]);
	assert.deepEqual(storedIds("target.snapshot", "t-j"), ["one-j"]);
	assert.equal(result.targets, 0);
});

test("retention keeps the newest snapshot of what an older build stored, and none of a removed Target", async () => {
	for (let i = 1; i <= 4; i++) rawInsert(`old-${i}`, "target.snapshot", snapshot("t-a", { name: `v${i}` }), 100 - i);
	assert.equal(db.targetDetail("t-a").name, "v4", "the newest one is served before the backfill runs too");
	for (let i = 1; i <= 3; i++) rawInsert(`c-${i}`, "target.snapshot", snapshot("t-c"), 100 - i);
	rawInsert("c-ada", "target.snapshot", snapshot("t-c"), 50, ADA.ownerUserId);
	rawInsert("gone-1", "target.snapshot", snapshot("t-gone"), 90);
	rawInsert("gone-2", "target.snapshot", snapshot("t-gone"), 80);
	rawInsert("gone-removed", "target.removed", { target_id: "t-gone" }, 70);
	rawInsert("gone-log", "target.log", { target_id: "t-gone", kind: "wake", message: "x" }, 85);
	rawInsert("back-removed", "target.removed", { target_id: "t-back" }, 70);
	rawInsert("back-1", "target.snapshot", snapshot("t-back"), 60);
	rawInsert("solo", "target.snapshot", snapshot("t-solo"), 60 * 86_400);

	const result = await createRetention({ now: () => NOW, days: 30 }).runOnce({ backfill: true });
	assert.deepEqual(storedIds("target.snapshot", "t-a"), ["old-4"]);
	assert.deepEqual(storedIds("target.snapshot", "t-c"), ["c-ada"], "the linked owner's newer snapshot replaces the unowned ones");
	assert.deepEqual(storedIds("target.snapshot", "t-gone"), []);
	assert.deepEqual(storedIds("target.log", "t-gone"), ["gone-log"]);
	assert.deepEqual(storedIds("target.snapshot", "t-back"), ["back-1"], "a snapshot newer than the removal stays");
	assert.deepEqual(storedIds("target.snapshot", "t-solo"), ["solo"], "the only snapshot stays, however old");
	assert.equal(result.targets, 3 + 3 + 2);
	assert.equal((await createRetention({ now: () => NOW, days: 30 }).runOnce({ backfill: true })).targets, 0);
});

test("an existing database gets the Target index, and the reads use it", () => {
	d().exec("DROP INDEX idx_events_target");
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	db.open(process.env.TARGET_SERVER_DB);
	const index = d().prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_events_target'").get();
	assert.match(index.sql, /ON events\(kind, json_extract\(data, '\$\.target_id'\)\)/);
	for (const kind of ["target.snapshot", "target.log"]) {
		const plan = d()
			.prepare(`EXPLAIN QUERY PLAN SELECT data FROM events WHERE kind = '${kind}' AND json_extract(data, '$.target_id') = ?`)
			.all()
			.map((r) => r.detail)
			.join(" | ");
		assert.match(plan, /USING INDEX idx_events_target \(kind=\? AND <expr>=\?\)/);
	}
});

// --- Reads ----------------------------------------------------------------------

/** One active Target: M1 done and released with two workflows, M2 running, M3 planned, and a planner. */
function seedTarget(device = null) {
	seedWorkflow("wf-one", { name: "Build it", status: "completed", done: 3, total: 3, input: 1000, output: 100, cost: 1.25, secondsAgo: 300, device });
	seedWorkflow("wf-two", { name: "Ship it", status: "completed", done: 2, total: 2, input: 2000, output: 200, cost: 2.5, secondsAgo: 200, device });
	seedWorkflow("wf-three", { name: "Extend it", status: "running", done: 1, total: 4, input: 400, output: 40, cost: 0.5, secondsAgo: 5, device });
	seedWorkflow("wf-planner", { name: "Planner", status: "waiting", done: 6, total: 7, input: 50, output: 5, cost: 0.25, secondsAgo: 60, device });
	seedWorkflow("wf-other", { name: "Not linked", status: "completed", done: 1, total: 1, input: 9999, output: 999, cost: 99, device });
	store(
		"target.snapshot",
		snapshot("t-main", {
			name: "Main",
			planner_workflow_id: "wf-planner",
			// Out of order on purpose: the API answers in position order.
			milestones: [
				milestone(2, "running", { workflow_ids: ["wf-three", "wf-unseen-0001"], created_by: "operator" }),
				milestone(1, "done", { workflow_ids: ["wf-one", "wf-two"], release: { version: "v0.1.0", tag: "main-v0.1.0", created_at: at(150) } }),
				milestone(3, "planned"),
			],
		}),
		{ secondsAgo: 50, device },
	);
}

const MAIN_SUMMARY = {
	targetId: "t-main",
	name: "Main",
	instanceId: INSTANCE,
	user: "Ada",
	status: "active",
	displayStatus: "active",
	plannerPaused: false,
	milestoneCount: 3,
	milestonesDone: 1,
	milestones: [
		{ position: 1, title: "Milestone 1", status: "done" },
		{ position: 2, title: "Milestone 2", status: "running" },
		{ position: 3, title: "Milestone 3", status: "planned" },
	],
	current: { position: 2, title: "Milestone 2" },
	workflowCount: 4,
	tokensIn: 3450,
	tokensOut: 345,
	estCost: 4.5,
	lastActivity: at(5),
};

test("listTargets returns exactly the contract's fields", () => {
	seedTarget();
	assert.deepEqual(db.listTargets(), [MAIN_SUMMARY]);
});

test("targetDetail returns exactly the contract's fields, with the milestones' workflows, the planner and the log", () => {
	seedTarget();
	const log = (message, secondsAgo, kind, milestone_id = null) =>
		store("target.log", { target_id: "t-main", milestone_id, kind, message, created_at: at(secondsAgo) });
	log("Oldest", 90, "operator");
	log("Newest", 10, "decision", "ms-2");
	log("Middle", 40, "release", "ms-1");
	store("target.log", { target_id: "t-else", milestone_id: null, kind: "wake", message: "Another Target's", created_at: at(1) });

	assert.deepEqual(db.targetDetail("t-main"), {
		...MAIN_SUMMARY,
		goal: "The goal",
		doneCriteria: "The criteria",
		plannerWorkflowId: "wf-planner",
		releaseTagPattern: "v0.N.0",
		planner: { workflowId: "wf-planner", name: "Planner", agent: "claude", status: "waiting", quotaWait: null, estCost: 0.25 },
		milestones: [
			{
				milestoneId: "ms-1",
				position: 1,
				title: "Milestone 1",
				status: "done",
				createdBy: "planner",
				release: { version: "v0.1.0", tag: "main-v0.1.0", createdAt: at(150) },
				workflows: [
					{ workflowId: "wf-one", name: "Build it", status: "completed", steps: { done: 3, total: 3 }, quotaWait: null, tokensIn: 1000, tokensOut: 100, estCost: 1.25 },
					{ workflowId: "wf-two", name: "Ship it", status: "completed", steps: { done: 2, total: 2 }, quotaWait: null, tokensIn: 2000, tokensOut: 200, estCost: 2.5 },
				],
			},
			{
				milestoneId: "ms-2",
				position: 2,
				title: "Milestone 2",
				status: "running",
				createdBy: "operator",
				release: null,
				workflows: [
					{ workflowId: "wf-three", name: "Extend it", status: "running", steps: { done: 1, total: 4 }, quotaWait: null, tokensIn: 400, tokensOut: 40, estCost: 0.5 },
					// Linked on the hub, nothing reported yet: it keeps its place with a null status.
					{ workflowId: "wf-unseen-0001", name: "wf-unsee", status: null, steps: { done: 0, total: 0 }, quotaWait: null, tokensIn: 0, tokensOut: 0, estCost: null },
				],
			},
			{ milestoneId: "ms-3", position: 3, title: "Milestone 3", status: "planned", createdBy: "planner", release: null, workflows: [] },
		],
		log: [
			{ kind: "decision", milestoneId: "ms-2", message: "Newest", createdAt: at(10) },
			{ kind: "release", milestoneId: "ms-1", message: "Middle", createdAt: at(40) },
			{ kind: "operator", milestoneId: null, message: "Oldest", createdAt: at(90) },
		],
	});
	assert.equal(db.targetDetail("t-nope"), null);
});

test("a Target's totals are the sum of its workflows' rows in the workflow list", () => {
	seedTarget();
	const linked = new Set(["wf-one", "wf-two", "wf-three", "wf-planner"]);
	const rows = db.listWorkflows({}).workflows.filter((w) => linked.has(w.workflowId));
	assert.equal(rows.length, 4);
	const sum = (pick) => rows.reduce((n, w) => n + pick(w), 0);
	for (const target of [db.listTargets()[0], db.targetDetail("t-main")]) {
		assert.equal(target.tokensIn, sum((w) => w.tokens.input));
		assert.equal(target.tokensOut, sum((w) => w.tokens.output));
		assert.equal(target.estCost, sum((w) => w.costUsd));
	}
	for (const workflow of db.targetDetail("t-main").milestones.flatMap((m) => m.workflows)) {
		const row = rows.find((w) => w.workflowId === workflow.workflowId);
		if (!row) continue;
		assert.deepEqual(
			[workflow.name, workflow.status, workflow.steps.done, workflow.steps.total, workflow.tokensIn, workflow.tokensOut, workflow.estCost],
			[row.name, row.status, row.stepsDone, row.stepsTotal, row.tokens.input, row.tokens.output, row.costUsd],
		);
	}
});

test("a planner that is also listed in a milestone is counted once, and an unpriced Target costs null", () => {
	seedWorkflow("wf-planner", { name: "Planner", status: "running", done: 0, total: 1, input: 10, output: 1, cost: 0.5 });
	store("target.snapshot", snapshot("t-twice", { planner_workflow_id: "wf-planner", milestones: [milestone(1, "running", { workflow_ids: ["wf-planner"] })] }));
	store("target.snapshot", snapshot("t-empty", { milestones: [milestone(1, "skipped"), milestone(2, "done")] }));
	const byId = new Map(db.listTargets().map((t) => [t.targetId, t]));
	assert.deepEqual([byId.get("t-twice").tokensIn, byId.get("t-twice").estCost], [10, 0.5]);
	const empty = byId.get("t-empty");
	assert.deepEqual([empty.estCost, empty.tokensIn, empty.workflowCount], [null, 0, 0]);
	assert.deepEqual([empty.milestoneCount, empty.milestonesDone, empty.current], [2, 1, null], "skipped is neither done nor current");
});

test("the status filter takes display statuses: paused is an active Target with its planner paused", () => {
	store("target.snapshot", snapshot("t-active"), { secondsAgo: 5 });
	store("target.snapshot", snapshot("t-paused", { planner_paused: true }), { secondsAgo: 4 });
	store("target.snapshot", snapshot("t-achieved", { status: "achieved", planner_paused: true }), { secondsAgo: 3 });
	store("target.snapshot", snapshot("t-draft", { status: "draft" }), { secondsAgo: 2 });
	store("target.snapshot", snapshot("t-abandoned", { status: "abandoned" }), { secondsAgo: 1 });
	const ids = (status) => db.listTargets({ status }).map((t) => t.targetId);
	assert.deepEqual(ids(null), ["t-abandoned", "t-draft", "t-achieved", "t-paused", "t-active"], "newest activity first");
	for (const status of ["active", "paused", "achieved", "draft", "abandoned"]) assert.deepEqual(ids(status), [`t-${status}`]);
	assert.deepEqual(ids("nonsense"), []);
	const paused = db.targetDetail("t-paused");
	assert.deepEqual([paused.status, paused.displayStatus, paused.plannerPaused], ["active", "paused", true]);
	assert.equal(db.targetDetail("t-achieved").displayStatus, "achieved", "only an active Target reads paused");
});

test("the owner scope hides other owners' Targets, logs and workflows", () => {
	seedTarget(ADA);
	store("target.log", { target_id: "t-main", kind: "wake", message: "Ada's" }, { device: ADA });
	store("target.log", { target_id: "t-main", kind: "wake", message: "Bob's" }, { device: BOB });
	// Bob's Target names one of Ada's workflows: its numbers must not reach him.
	store("target.snapshot", snapshot("t-bob", { milestones: [milestone(1, "running", { workflow_ids: ["wf-one"] })] }), { device: BOB });

	const ada = { ownerUserId: ADA.ownerUserId };
	const bob = { ownerUserId: BOB.ownerUserId };
	assert.deepEqual(db.listTargets(ada).map((t) => t.targetId), ["t-main"]);
	assert.deepEqual(db.targetDetail("t-main", ada).log.map((l) => l.message), ["Ada's"]);
	assert.equal(db.targetDetail("t-bob", ada), null);
	assert.deepEqual(db.listTargets(bob).map((t) => [t.targetId, t.tokensIn, t.estCost]), [["t-bob", 0, null]]);
	assert.deepEqual(db.targetDetail("t-bob", bob).milestones[0].workflows[0].status, null);
	assert.equal(db.targetDetail("t-main", bob), null);
	assert.deepEqual(db.listTargets().map((t) => t.targetId).sort(), ["t-bob", "t-main"], "without a scope both are listed");
});

test("without a scope, the log comes from the sender of the snapshot that is served", () => {
	// Linked: the owner's entries, plus the unowned ones the hub sent before it was linked.
	store("target.log", { target_id: "t-l", kind: "wake", message: "Before linking" }, { secondsAgo: 40 });
	store("target.snapshot", snapshot("t-l"), { device: ADA, secondsAgo: 30 });
	store("target.log", { target_id: "t-l", kind: "decision", message: "Ada's" }, { device: ADA, secondsAgo: 20 });
	store("target.log", { target_id: "t-l", kind: "release", message: "Bob's" }, { device: BOB, secondsAgo: 10 });
	assert.deepEqual(db.targetDetail("t-l").log.map((l) => l.message), ["Ada's", "Before linking"]);
	// Unowned: only the entries of the instance that reports it.
	store("target.snapshot", snapshot("t-u"), { instance: "inst-one", secondsAgo: 30 });
	store("target.log", { target_id: "t-u", kind: "wake", message: "One's" }, { instance: "inst-one", secondsAgo: 20 });
	store("target.log", { target_id: "t-u", kind: "wake", message: "Two's" }, { instance: "inst-two", secondsAgo: 10 });
	assert.deepEqual(db.targetDetail("t-u").log.map((l) => l.message), ["One's"]);
});

test("without a scope, a linked hub's snapshot beats a newer one that has no owner", () => {
	store("target.snapshot", snapshot("t-a", { name: "Linked" }), { device: ADA, secondsAgo: 10 });
	store("target.snapshot", snapshot("t-a", { name: "Token" }), { secondsAgo: 1 });
	assert.deepEqual(db.listTargets().map((t) => t.name), ["Linked"]);
	assert.equal(db.targetDetail("t-a").name, "Linked");
});

// --- The workflow's side of the link ---------------------------------------------

test("a workflow row carries the Target and milestone its hub last reported, and names them", () => {
	seedTarget();
	const link = (targetId, milestoneId, secondsAgo) =>
		store("workflow.updated", { name: "Build it", target_id: targetId, milestone_id: milestoneId }, { workflowId: "wf-one", secondsAgo });
	const read = () => {
		const { targetId, milestoneId, target } = db.workflowDetail("wf-one").workflow;
		assert.deepEqual(db.listWorkflows({}).workflows.find((w) => w.workflowId === "wf-one").target, target);
		return { targetId, milestoneId, target };
	};
	const none = { targetId: null, milestoneId: null, target: null };
	assert.deepEqual(read(), none, "a hub from before Targets never sends the fields");

	link("t-main", "ms-1", 40);
	const linked = { targetId: "t-main", milestoneId: "ms-1", target: { name: "Main", position: 1, title: "Milestone 1" } };
	assert.deepEqual(read(), linked);
	store("workflow.updated", { name: "Renamed" }, { workflowId: "wf-one", secondsAgo: 30 });
	assert.deepEqual(read(), linked, "an update without the fields changes nothing");
	link("t-main", "ms-new", 25);
	assert.deepEqual(read().target, { name: "Main", position: null, title: null }, "a milestone the snapshot does not have yet");
	link("t-unknown", "ms-1", 20);
	assert.deepEqual(read(), { targetId: "t-unknown", milestoneId: "ms-1", target: null });
	link(null, null, 10);
	assert.deepEqual(read(), none, "the newest report wins even when it says null");
});

test("missing or malformed snapshot fields read as empty values, not as an error", () => {
	store("target.snapshot", { target_id: "t-bare-0001" });
	store("target.snapshot", snapshot("t-odd", { name: 7, goal: null, milestones: [null, "x", { workflow_ids: "no", release: "v1" }] }));
	const bare = db.targetDetail("t-bare-0001");
	assert.deepEqual([bare.name, bare.status, bare.goal, bare.milestones, bare.planner, bare.current], ["t-bare-0", "draft", "", [], null, null]);
	const odd = db.targetDetail("t-odd");
	assert.deepEqual([odd.name, odd.goal], ["t-odd", ""]);
	assert.deepEqual(odd.milestones, [{ milestoneId: null, position: 1, title: "", status: "planned", createdBy: null, release: null, workflows: [] }]);
});
