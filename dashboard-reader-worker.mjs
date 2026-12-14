/**
 * Worker-thread entry for the dashboard reader (see dashboard-reader.mjs).
 *
 * It answers one job at a time from the main thread: `{ id, op, dbPath, args }`.
 * Each job runs the named read (dashboard-reads.mjs) against a read-only
 * DatabaseSync connection for `dbPath`. The connection is kept while the file it
 * opened is still there; if the file is replaced (a new database at the same path,
 * say an org deleted and its path reused) or removed, the connection is closed and a
 * new one is opened, so a read never serves a file the path no longer names.
 * The operations starting with `__` exist only for tests and are enabled by
 * `workerData.allowTestHooks`.
 */
import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import v8 from "node:v8";
import { openReadOnlyDb, withReadHandle } from "./db.mjs";
import { READ_OPS } from "./dashboard-reads.mjs";

const connections = new Map(); // dbPath -> { connection, identity }

/** What the file at `dbPath` is right now: a replaced file has a new inode or birth time. */
function fileIdentity(dbPath) {
	const st = fs.statSync(dbPath);
	return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}

function dropConnection(dbPath) {
	const held = connections.get(dbPath);
	if (!held) return;
	connections.delete(dbPath);
	try {
		held.connection.close();
	} catch {
		// already closed
	}
}

function connectionFor(dbPath) {
	let identity;
	try {
		identity = fileIdentity(dbPath);
	} catch (err) {
		dropConnection(dbPath);
		throw err;
	}
	const held = connections.get(dbPath);
	if (held && held.identity === identity) return held.connection;
	dropConnection(dbPath);
	const connection = openReadOnlyDb(dbPath);
	connections.set(dbPath, { connection, identity });
	return connection;
}

/** A busy loop that the main thread can still stop: it checks the clock between short waits. */
function burn(ms) {
	const cell = new Int32Array(new SharedArrayBuffer(4));
	const end = Date.now() + ms;
	while (Date.now() < end) Atomics.wait(cell, 0, 0, 20);
	return { slept: ms };
}

const TEST_OPS = {
	__sleep: (args) => burn(args.ms),
	// One uninterruptible wait for the whole time, as a native query is: terminate() cannot end it early.
	__block: (args) => {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, args.ms);
		return { blocked: args.ms };
	},
	// Ends this worker thread before it replies, as a native crash would.
	__crash: () => process.exit(3),
};

function run(op, dbPath, args) {
	if (op === "info") return { heapSizeLimit: v8.getHeapStatistics().heap_size_limit };
	if (op.startsWith("__")) {
		if (!workerData.allowTestHooks || !TEST_OPS[op]) throw new Error(`unknown read: ${op}`);
		return TEST_OPS[op](args);
	}
	const read = READ_OPS[op];
	if (!read) throw new Error(`unknown read: ${op}`);
	return withReadHandle(connectionFor(dbPath), () => read(args));
}

parentPort.on("message", ({ id, op, dbPath, args }) => {
	// Tells the main thread the read has begun, so its time budget covers the run alone.
	parentPort.postMessage({ type: "started", id });
	try {
		parentPort.postMessage({ id, ok: true, value: run(op, dbPath, args) });
	} catch (err) {
		parentPort.postMessage({ id, ok: false, error: { message: String(err?.message ?? err), code: err?.code ?? null } });
	}
});

if (workerData.allowTestHooks && workerData.testStartDelayMs) burn(workerData.testStartDelayMs);
parentPort.postMessage({ type: "ready" });
