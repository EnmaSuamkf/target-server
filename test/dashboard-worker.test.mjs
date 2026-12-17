/**
 * The dashboard's activity reads run in a worker thread (dashboard-reader.mjs), so a
 * slow read can never hold the event loop that serves /health and ingest. These tests
 * pin that: a worker read equals the direct call; /health answers while a slow worker
 * job runs; a crashed worker restarts; repeated crashes fall back to the main thread;
 * a job over the timeout answers 503 and recycles the worker.
 *
 * The slow and crashing jobs are test-only operations, enabled by
 * TARGET_DASHBOARD_READER_TEST_HOOKS=1 (set below, before the server loads).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-dashboard-worker-"));
const dbPath = path.join(tmpDir, "t.db");
process.env.TARGET_SERVER_DB = dbPath;
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "ab".repeat(32);
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";
process.env.TARGET_DASHBOARD_READER_TEST_HOOKS = "1";

// Capture the boot log line the reader writes through the server's log function.
const bootLog = [];
const realConsoleLog = console.log;
console.log = (...args) => {
	bootLog.push(args.join(" "));
	realConsoleLog(...args);
};

const { server, dashboardReader } = await import("../server.mjs");
const { createDashboardReader } = await import("../dashboard-reader.mjs");
const db = await import("../db.mjs");
const fixture = await import("./dashboard-queries.fixture.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;

const normalize = (value) => JSON.parse(JSON.stringify(value));
const waitFor = async (predicate, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

const cases = [
	["stats", {}],
	["listInstances", {}],
	["listUsers", {}],
	["recentEvents", { limit: 100 }],
	["listWorkflows", { limit: 2, offset: 2 }],
	["listWorkflowNames", { ownerUserId: fixture.OWNER_ADA }],
	["workflowDetail", { workflowId: fixture.WORKFLOW.api, ownerUserId: null }],
	["listTargets", { status: "active" }],
	["targetDetail", { targetId: "target-worker", ownerUserId: null }],
];

const direct = (op, args) => {
	if (op === "workflowDetail") return db.workflowDetail(args.workflowId, { ownerUserId: args.ownerUserId });
	if (op === "targetDetail") return db.targetDetail(args.targetId, { ownerUserId: args.ownerUserId });
	return db[op === "listInstances" ? "listInstances" : op](args);
};

let adminCookie = "";

before(async () => {
	db.open(dbPath);
	fixture.buildFixture(db);
	const milestones = [{ milestone_id: "m1", position: 1, title: "One", status: "running", workflow_ids: [fixture.WORKFLOW.api] }];
	const snapshot = { target_id: "target-worker", name: "Worker", status: "active", milestones };
	db.insertEvent(fixture.INSTANCE.ci, "0.9.1", { id: "target-worker-1", kind: "target.snapshot", data: snapshot }, "2026-02-01T00:00:00.000Z", null);
	assert.equal(db.targetDetail("target-worker").milestones[0].workflows[0].workflowId, fixture.WORKFLOW.api);
	const login = await fetch(`${base}/api/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ email: "admin@admin.com", password: "password-target-server" }),
	});
	assert.equal(login.status, 200);
	adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
	await login.text();
});

after(() => {
	console.log = realConsoleLog;
	server.close();
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("the reader thread is started at boot and says so once", async () => {
	await waitFor(() => bootLog.some((line) => line.includes("dashboard reads: worker thread ready")));
	assert.equal(bootLog.filter((line) => line.includes("dashboard reads: worker thread ready")).length, 1);
	assert.equal(dashboardReader.stats().ready, true);
});

test("a read through the worker equals the direct call, for every activity read", async () => {
	for (const [op, args] of cases) {
		const { value, reader } = await dashboardReader.read(op, dbPath, args);
		assert.equal(reader, "worker", op);
		assert.deepEqual(normalize(value), normalize(direct(op, args)), `${op} differs from the direct call`);
	}
});

test("activity responses say which reader produced them", async () => {
	const res = await fetch(`${base}/api/workflows?limit=2&offset=0`, { headers: { cookie: adminCookie } });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("x-target-reader"), "worker");
	await res.text();
});

test("while a slow worker job runs, /health still answers in under 200 ms", async () => {
	const slow = dashboardReader.read("__sleep", dbPath, { ms: 1500 });
	let slowDone = false;
	slow.then(() => (slowDone = true));
	await new Promise((resolve) => setTimeout(resolve, 150));
	const started = performance.now();
	const res = await fetch(`${base}/health`);
	const elapsed = performance.now() - started;
	assert.equal(res.status, 200);
	await res.text();
	assert.equal(slowDone, false, "the slow job must still be running while /health is probed");
	assert.ok(elapsed < 200, `/health took ${Math.round(elapsed)} ms while a worker job was running`);
	const { value } = await slow;
	assert.deepEqual(value, { slept: 1500 });
});

test("the worker has a capped old generation", () => {
	assert.equal(dashboardReader.stats().heapMb, 128);
});

test("a crashed worker is restarted, and the next read works", async () => {
	const logs = [];
	const reader = createDashboardReader({ log: (line) => logs.push(line), allowTestHooks: true, jobTimeoutMs: 5000 });
	try {
		await assert.rejects(reader.read("__crash", dbPath, {}), (err) => err.code === "worker_crashed" && err.statusCode === 503);
		const again = await reader.read("stats", dbPath, {});
		assert.equal(again.reader, "worker");
		assert.deepEqual(normalize(again.value), normalize(direct("stats", {})));
		const stats = reader.stats();
		assert.equal(stats.crashes, 1);
		assert.equal(stats.starts, 2);
		assert.equal(stats.fallback, false);
		assert.ok(logs.some((line) => line.includes("restarting it")));
	} finally {
		reader.close();
	}
});

test("repeated crashes fall back to the main thread, and that is logged", async () => {
	const logs = [];
	const reader = createDashboardReader({ log: (line) => logs.push(line), allowTestHooks: true, jobTimeoutMs: 5000, maxCrashes: 3 });
	try {
		for (let i = 0; i < 3; i += 1) {
			await assert.rejects(reader.read("__crash", dbPath, {}), (err) => err.code === "worker_crashed");
		}
		assert.equal(reader.stats().fallback, true);
		assert.ok(logs.some((line) => line.includes("falling back to the main thread")));
		const fallback = await reader.read("stats", dbPath, {});
		assert.equal(fallback.reader, "main");
		assert.deepEqual(normalize(fallback.value), normalize(direct("stats", {})));
	} finally {
		reader.close();
	}
});

test("a job over the timeout answers 503 at once, and the worker is recycled", async () => {
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, jobTimeoutMs: 300 });
	try {
		const started = Date.now();
		await assert.rejects(
			reader.read("__sleep", dbPath, { ms: 3000 }),
			(err) => err.code === "dashboard_read_timeout" && err.statusCode === 503,
		);
		assert.ok(Date.now() - started < 2000, "the timeout must not wait for the slow job");
		assert.equal(reader.stats().timeouts, 1);
		const after = await reader.read("stats", dbPath, {});
		assert.equal(after.reader, "worker");
		assert.equal(reader.stats().starts, 2, "a fresh worker replaces the recycled one");
	} finally {
		reader.close();
	}
});

test("the server answers 503 when the reader times out, and does not cache it", async () => {
	const original = dashboardReader.read;
	dashboardReader.read = async () => {
		throw Object.assign(new Error("took too long"), { code: "dashboard_read_timeout", statusCode: 503 });
	};
	try {
		const res = await fetch(`${base}/api/instances?probe=timeout`, { headers: { cookie: adminCookie } });
		assert.equal(res.status, 503);
		assert.equal(res.headers.get("cache-control"), "no-store");
		assert.deepEqual(await res.json(), { error: "dashboard_read_timeout" });
	} finally {
		dashboardReader.read = original;
	}
});

test("the reader's connection is read-only, skips migrations, and needs no org context", () => {
	const ro = db.openReadOnlyDb(dbPath);
	try {
		assert.throws(() => ro.exec("CREATE TABLE should_not_exist (x INTEGER)"), /readonly|read-only/i);
		const tables = ro.prepare("SELECT name FROM sqlite_master WHERE name = 'should_not_exist'").all();
		assert.equal(tables.length, 0);
		assert.ok(ro.prepare("SELECT COUNT(*) AS n FROM events").get().n > 0);
	} finally {
		ro.close();
	}
});

test("a database file replaced at the same path is read as the new file, not the old one", async () => {
	const dir = fs.mkdtempSync(path.join(tmpDir, "replaced-"));
	const target = path.join(dir, "org.db");
	db.open().exec("PRAGMA wal_checkpoint(TRUNCATE);");
	fs.copyFileSync(dbPath, target);
	const setJournal = new DatabaseSync(target);
	setJournal.exec("PRAGMA journal_mode = DELETE;");
	setJournal.close();
	const reader = createDashboardReader({ log: () => {}, jobTimeoutMs: 5000 });
	try {
		const before = await reader.read("stats", target, {});
		const next = path.join(dir, "next.db");
		fs.copyFileSync(target, next);
		const raw = new DatabaseSync(next);
		raw.prepare("INSERT INTO events (id, instance_id, kind, received_at) VALUES ('replaced-ev', 'inst-replaced', 'heartbeat', '2026-06-01T00:00:00.000Z')").run();
		raw.close();
		fs.renameSync(next, target);
		const after = await reader.read("stats", target, {});
		assert.equal(after.value.totalEvents, before.value.totalEvents + 1, "the reader still served the replaced file");
	} finally {
		reader.close();
	}
});

test("a read waiting behind another read is not charged for that wait", async () => {
	// Each read runs 600 ms; the second waits for the first, so its own run starts about 600 ms in.
	// A budget that counted the wait would expire (a 1 s budget covers the run, not 1.2 s of both).
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, jobTimeoutMs: 1000 });
	try {
		const [first, second] = await Promise.all([reader.read("__sleep", dbPath, { ms: 600 }), reader.read("__sleep", dbPath, { ms: 600 })]);
		assert.equal(first.value.slept, 600);
		assert.equal(second.value.slept, 600);
		assert.equal(reader.stats().starts, 1, "no worker was recycled");
		assert.equal(reader.stats().timeouts, 0);
	} finally {
		reader.close();
	}
});

test("a worker slower to start than a read's budget is not charged to the reads waiting for it", async () => {
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, jobTimeoutMs: 500, testStartDelayMs: 1000 });
	try {
		// The first read is already with the starting worker; the second waits in the queue.
		const reads = await Promise.all([reader.read("stats", dbPath, {}), reader.read("stats", dbPath, {})]);
		for (const { value, reader: by } of reads) {
			assert.equal(by, "worker");
			assert.deepEqual(normalize(value), normalize(direct("stats", {})));
		}
		assert.equal(reader.stats().starts, 1, "the starting worker was recycled");
		assert.equal(reader.stats().timeouts, 0);
	} finally {
		reader.close();
	}
});

test("a worker that does not start within the start-up budget answers 503 and is recycled", async () => {
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, startTimeoutMs: 200, testStartDelayMs: 5000 });
	try {
		const started = Date.now();
		await assert.rejects(
			reader.read("stats", dbPath, {}),
			(err) => err.code === "dashboard_read_timeout" && err.statusCode === 503 && /none was ready after/.test(err.message),
		);
		assert.ok(Date.now() - started < 4000, "the read must not wait for the slow start");
		assert.equal(reader.stats().timeouts, 1);
		assert.equal(reader.stats().ready, false);
	} finally {
		reader.close();
	}
});

test("a queued read waits at most its own budget plus one start-up budget, however often its wait restarts", async () => {
	// The last read meets three waits: behind a read that times out (950 ms), for a slow start (900 ms) and
	// behind another read (900 ms). Each one fits its budget, but together they pass the limit of 1000 + 1200 ms.
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, jobTimeoutMs: 1000, startTimeoutMs: 1200, testStartDelayMs: 900 });
	try {
		await waitFor(() => reader.stats().ready);
		const slow = assert.rejects(reader.read("__sleep", dbPath, { ms: 5000 }), (err) => err.code === "dashboard_read_timeout");
		await new Promise((resolve) => setTimeout(resolve, 50));
		// How this one ends does not matter: it only has to be ahead in the queue.
		const ahead = reader.read("__sleep", dbPath, { ms: 900 }).catch(() => {});
		await assert.rejects(reader.read("stats", dbPath, {}), (err) => err.statusCode === 503);
		await Promise.all([slow, ahead]);
	} finally {
		reader.close();
	}
});

test("a timeout fails the read that ran long and recycles the worker; a read that waited past its budget fails alone", async () => {
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, jobTimeoutMs: 800 });
	try {
		const slow = reader.read("__sleep", dbPath, { ms: 3000 });
		const queued = reader.read("stats", dbPath, {});
		// The queued read waited behind the slow one for its whole budget, so it fails on its own.
		// Both outcomes are attached before either is awaited: the queued one settles first.
		const slowOutcome = assert.rejects(slow, (err) => err.code === "dashboard_read_timeout" && err.statusCode === 503);
		const queuedOutcome = assert.rejects(queued, (err) => err.code === "dashboard_reader_busy" && err.statusCode === 503);
		await slowOutcome;
		await queuedOutcome;
		const next = await reader.read("stats", dbPath, {});
		assert.equal(next.reader, "worker");
		assert.deepEqual(normalize(next.value), normalize(direct("stats", {})));
		assert.equal(reader.stats().starts, 2, "a fresh worker replaced the recycled one");
		assert.equal(reader.stats().timeouts, 1);
	} finally {
		reader.close();
	}
});

test("the fallback to the main thread ends after its window, and the worker is tried again", async () => {
	let clock = 1_000_000;
	const logs = [];
	const reader = createDashboardReader({
		log: (line) => logs.push(line),
		allowTestHooks: true,
		jobTimeoutMs: 5000,
		maxCrashes: 3,
		fallbackMs: 60_000,
		now: () => clock,
	});
	try {
		for (let i = 0; i < 3; i += 1) {
			await assert.rejects(reader.read("__crash", dbPath, {}), (err) => err.code === "worker_crashed");
		}
		assert.equal(reader.stats().fallback, true);
		assert.equal((await reader.read("stats", dbPath, {})).reader, "main");
		clock += 60_000;
		const again = await reader.read("stats", dbPath, {});
		assert.equal(again.reader, "worker");
		assert.equal(reader.stats().fallback, false);
		assert.ok(logs.some((line) => line.includes("trying the worker thread again")));
	} finally {
		reader.close();
	}
});

test("while a terminated worker is still busy, no replacement starts; the queued read runs once it has exited", async () => {
	const reader = createDashboardReader({ log: () => {}, allowTestHooks: true, jobTimeoutMs: 600 });
	try {
		// The worker is up first, so the blocking read's budget is not spent on start-up.
		while (!reader.stats().ready) await new Promise((resolve) => setTimeout(resolve, 10));
		// One uninterruptible wait longer than the budget: the read times out while the worker is still inside it.
		const blocked = reader.read("__block", dbPath, { ms: 800 });
		await assert.rejects(blocked, (err) => err.code === "dashboard_read_timeout" && err.statusCode === 503);
		assert.equal(reader.stats().retiring, true, "the terminated worker is not marked as retiring");
		// A read that arrives now must wait for the terminated worker to exit; no replacement may start meanwhile.
		const queued = reader.read("stats", dbPath, {});
		assert.equal(reader.stats().starts, 1, "a replacement started while the terminated worker was still busy");
		const next = await queued;
		assert.equal(next.reader, "worker");
		assert.deepEqual(normalize(next.value), normalize(direct("stats", {})));
		assert.equal(reader.stats().retiring, false, "the terminated worker has exited");
		assert.equal(reader.stats().starts, 2, "the queued read did not run on a replacement started after the exit");
		assert.equal(reader.stats().timeouts, 1);
	} finally {
		reader.close();
	}
});
