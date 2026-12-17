/**
 * Data retention (retention.mjs): plan snapshots keep only the newest valid one per
 * workflow, heartbeats older than the cutoff go, deletes run in batches that yield and
 * checkpoint, and pending otel_outbox events, the instances table and other kinds are
 * never touched. Every org database is swept.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-retention-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "ab".repeat(32);

const db = await import("../db.mjs");
const control = await import("../control-plane.mjs");
const { createRetention, heartbeatRetentionDays, RETENTION_BATCH_ROWS } = await import("../retention.mjs");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const INSTANCE = "inst-retention";
const DEVICE_OWNER_A = { id: "dev-a", ownerUserId: "owner-a" };

const d = () => db.open();

function store(id, kind, workflowId, receivedAt, data = {}, device = null) {
	return db.insertEvent(INSTANCE, "0.2.0", { id, kind, workflow_id: workflowId, created_at: receivedAt, data }, receivedAt, device);
}

/** A row as an older build stored it: no prune happens on this path. */
function rawInsert(id, kind, workflowId, receivedAt, data, owner = null) {
	d()
		.prepare(
			`INSERT INTO events (id, instance_id, kind, workflow_id, session_id, version, created_at, received_at, data, device_id, owner_user_id)
			 VALUES (?, ?, ?, ?, NULL, '0.2.0', ?, ?, ?, NULL, ?)`,
		)
		.run(id, INSTANCE, kind, workflowId, receivedAt, receivedAt, JSON.stringify(data), owner);
}

const planIds = (workflowId, owner = null) =>
	d()
		.prepare("SELECT id FROM events WHERE kind = 'workflow.plan' AND workflow_id = ? AND owner_user_id IS ? ORDER BY received_at, rowid")
		.all(workflowId, owner)
		.map((r) => r.id);

const countKind = (kind) => d().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = ?").get(kind).n;
const exists = (id) => d().prepare("SELECT 1 FROM events WHERE id = ?").get(id) != null;

const STEPS = [{ step_id: "s1", order_index: 0, kind: "command", status: "pending" }];
const PLAN = { name: "Plan", status: "draft", steps: STEPS };

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
	db.upsertInstance({ instance_id: INSTANCE, version: "0.2.0", user: { display_name: "Ada" } }, iso(0), null);
});

after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("storing a plan with steps deletes the older plans of its workflow", () => {
	assert.equal(store("pr-1", "workflow.plan", "wf-prune", iso(3000), PLAN), "inserted");
	assert.equal(store("pr-2", "workflow.plan", "wf-prune", iso(2000), PLAN), "inserted");
	assert.deepEqual(planIds("wf-prune"), ["pr-2"]);
	store("pr-3", "workflow.plan", "wf-prune", iso(1000), PLAN);
	assert.deepEqual(planIds("wf-prune"), ["pr-3"]);
	store("other-wf", "workflow.plan", "wf-other", iso(1500), PLAN);
	assert.deepEqual(planIds("wf-other"), ["other-wf"], "another workflow's plan is not touched");
});

test("a plan without a steps array deletes nothing", () => {
	store("np-1", "workflow.plan", "wf-nosteps", iso(3000), PLAN);
	assert.equal(store("np-2", "workflow.plan", "wf-nosteps", iso(2000), { name: "no steps", status: "draft" }), "inserted");
	assert.deepEqual(planIds("wf-nosteps"), ["np-1", "np-2"]);
	assert.equal(store("np-3", "workflow.plan", "wf-nosteps", iso(1000), { steps: "not an array" }), "inserted");
	assert.deepEqual(planIds("wf-nosteps"), ["np-1", "np-2", "np-3"]);
});

test("a duplicate plan stores nothing and deletes nothing", () => {
	store("dup-1", "workflow.plan", "wf-dup", iso(3000), PLAN);
	store("dup-2", "workflow.plan", "wf-dup", iso(2000), PLAN);
	assert.equal(store("dup-2", "workflow.plan", "wf-dup", iso(2000), PLAN), "duplicate");
	assert.deepEqual(planIds("wf-dup"), ["dup-2"]);
});

test("the backfill keeps exactly the newest valid plan per workflow and owner", async () => {
	rawInsert("bf-a1", "workflow.plan", "wf-backfill", iso(5000), PLAN);
	rawInsert("bf-a2", "workflow.plan", "wf-backfill", iso(4000), PLAN);
	rawInsert("bf-a3", "workflow.plan", "wf-backfill", iso(3000), PLAN);
	rawInsert("bf-a4", "workflow.plan", "wf-backfill", iso(2000), { name: "no steps" });
	rawInsert("bf-b1", "workflow.plan", "wf-only-invalid", iso(4000), { name: "x" });
	rawInsert("bf-b2", "workflow.plan", "wf-only-invalid", iso(3000), { name: "y" });
	rawInsert("bf-c1", "workflow.plan", "wf-owned", iso(4000), PLAN, "owner-x");
	rawInsert("bf-c2", "workflow.plan", "wf-owned", iso(3000), PLAN, "owner-x");
	rawInsert("bf-d1", "workflow.plan", "wf-owned", iso(2500), PLAN, "owner-y");

	const job = createRetention({ now: () => NOW, days: 30 });
	await job.runOnce({ backfill: true });

	assert.deepEqual(planIds("wf-backfill"), ["bf-a3"], "newest valid snapshot kept; the newer invalid one is not a usable plan");
	assert.deepEqual(planIds("wf-only-invalid"), ["bf-b2"], "with no valid plan, the newest row is kept");
	assert.deepEqual(planIds("wf-owned", "owner-x"), ["bf-c2"]);
	assert.deepEqual(planIds("wf-owned", "owner-y"), ["bf-d1"], "each owner keeps its own newest plan");
});

test("the heartbeat cutoff honours TARGET_HEARTBEAT_RETENTION_DAYS, defaulting to 30", async () => {
	assert.equal(heartbeatRetentionDays({}), 30);
	assert.equal(heartbeatRetentionDays({ TARGET_HEARTBEAT_RETENTION_DAYS: "" }), 30);
	assert.equal(heartbeatRetentionDays({ TARGET_HEARTBEAT_RETENTION_DAYS: "abc" }), 30);
	assert.equal(heartbeatRetentionDays({ TARGET_HEARTBEAT_RETENTION_DAYS: "0" }), 30);
	assert.equal(heartbeatRetentionDays({ TARGET_HEARTBEAT_RETENTION_DAYS: "-3" }), 30);
	assert.equal(heartbeatRetentionDays({ TARGET_HEARTBEAT_RETENTION_DAYS: "7" }), 7);
	assert.equal(heartbeatRetentionDays({ TARGET_HEARTBEAT_RETENTION_DAYS: "2.5" }), 2.5);

	rawInsert("hb-40", "heartbeat", null, iso(40 * DAY), {});
	rawInsert("hb-20", "heartbeat", null, iso(20 * DAY), {});
	rawInsert("hb-2", "heartbeat", null, iso(2 * DAY), {});
	await createRetention({ now: () => NOW, days: 30 }).runOnce();
	assert.equal(exists("hb-40"), false, "older than 30 days: removed");
	assert.equal(exists("hb-20"), true);
	assert.equal(exists("hb-2"), true);
	await createRetention({ now: () => NOW, days: 7 }).runOnce();
	assert.equal(exists("hb-20"), false, "with a 7-day setting the 20-day-old heartbeat goes too");
	assert.equal(exists("hb-2"), true);
});

test("pending otel_outbox events survive the sweep; sent ones do not", async () => {
	rawInsert("hb-pending", "heartbeat", null, iso(40 * DAY), {});
	rawInsert("hb-sent", "heartbeat", null, iso(40 * DAY), {});
	db.enqueueOtelEvent("hb-pending", "heartbeat", iso(0));
	d()
		.prepare("INSERT INTO otel_outbox (event_id, kind, status, attempts, next_attempt_at, created_at) VALUES ('hb-sent', 'heartbeat', 'sent', 1, ?, ?)")
		.run(iso(0), iso(0));
	await createRetention({ now: () => NOW, days: 30 }).runOnce();
	assert.equal(exists("hb-pending"), true, "a pending outbox row protects its event");
	assert.equal(exists("hb-sent"), false);
});

test("deletes run in batches of at most 2000 rows, yielding between them so other timers fire", async () => {
	const total = RETENTION_BATCH_ROWS * 2 + 500;
	d().exec("BEGIN");
	for (let i = 0; i < total; i += 1) rawInsert(`bulk-${i}`, "heartbeat", null, iso(60 * DAY), {});
	d().exec("COMMIT");

	let ticks = 0;
	const ticker = setInterval(() => (ticks += 1), 0);
	const seen = [];
	try {
		const result = await createRetention({
			now: () => NOW,
			days: 30,
			onBatch: (size) => seen.push({ size, ticks }),
		}).runOnce();
		assert.equal(seen.length, 3);
		assert.deepEqual(
			seen.map((b) => b.size),
			[RETENTION_BATCH_ROWS, RETENTION_BATCH_ROWS, 500],
		);
		assert.ok(seen.every((b) => b.size <= RETENTION_BATCH_ROWS));
		assert.ok(seen[2].ticks > seen[0].ticks, "a timer must fire between batches");
		assert.ok(result.heartbeats >= total);
	} finally {
		clearInterval(ticker);
	}
	assert.equal(d().prepare("SELECT COUNT(*) AS n FROM events WHERE id LIKE 'bulk-%'").get().n, 0);
});

test("other kinds and the instances table are never touched", async () => {
	rawInsert("old-step", "step.added", "wf-kinds", iso(90 * DAY), { step_id: "s", order_index: 0 });
	rawInsert("old-usage", "usage.snapshot", "wf-kinds", iso(90 * DAY), { input_tokens: 1, output_tokens: 1 });
	rawInsert("old-created", "workflow.created", "wf-kinds", iso(90 * DAY), { name: "kinds" });
	const before = { steps: countKind("step.added"), usage: countKind("usage.snapshot"), created: countKind("workflow.created") };
	const instancesBefore = d().prepare("SELECT instance_id, events_count, last_seen_at FROM instances ORDER BY instance_id").all();
	await createRetention({ now: () => NOW, days: 30 }).runOnce({ backfill: true });
	assert.deepEqual(
		{ steps: countKind("step.added"), usage: countKind("usage.snapshot"), created: countKind("workflow.created") },
		before,
	);
	assert.deepEqual(d().prepare("SELECT instance_id, events_count, last_seen_at FROM instances ORDER BY instance_id").all(), instancesBefore);
});

test("each run logs one retention summary line", async () => {
	const lines = [];
	await createRetention({ now: () => NOW, days: 30, log: (line) => lines.push(line) }).runOnce({ backfill: true });
	assert.equal(lines.length, 1);
	assert.match(lines[0], /^retention: plans removed=\d+, target snapshots removed=\d+, heartbeats removed=\d+, batches=\d+, seconds=\d+\.\d\d$/);
});

test("every organization database is swept, not only the default one", async () => {
	const dbPath = path.join(tmpDir, "second.db");
	const org = control.createOrganization({ slug: "second-org", name: "Second", dbPath });
	await db.runWithOrg(org.id, async () => {
		db.open();
		db.upsertInstance({ instance_id: "inst-second", version: "0.2.0", user: { display_name: "Bo" } }, iso(0), null);
		db.insertEvent("inst-second", "0.2.0", { id: "second-hb", kind: "heartbeat", created_at: iso(40 * DAY), data: {} }, iso(40 * DAY), null);
	});
	await createRetention({ now: () => NOW, days: 30 }).runOnce();
	const left = await db.runWithOrg(org.id, () => db.open().prepare("SELECT COUNT(*) AS n FROM events WHERE id = 'second-hb'").get().n);
	assert.equal(left, 0);
});

test("a sweep keeps going when its organization handle is closed between batches", async () => {
	const total = RETENTION_BATCH_ROWS + 300;
	d().exec("BEGIN");
	for (let i = 0; i < total; i += 1) rawInsert(`evict-${i}`, "heartbeat", null, iso(60 * DAY), {});
	d().exec("COMMIT");
	let closed = false;
	// What LRU eviction does to an idle org in the middle of a sweep: the handle is closed.
	const job = createRetention({
		now: () => NOW,
		days: 30,
		onBatch: () => {
			if (!closed) {
				closed = true;
				db.closeOrgDb(db.DEFAULT_ORG_ID);
			}
		},
	});
	const result = await job.runOnce();
	assert.ok(closed, "the handle was closed during the sweep");
	assert.ok(result.heartbeats >= total, `removed ${result.heartbeats}, expected at least ${total}`);
	assert.equal(d().prepare("SELECT COUNT(*) AS n FROM events WHERE id LIKE 'evict-%'").get().n, 0);
});
