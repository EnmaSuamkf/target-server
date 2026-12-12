/**
 * Worker-thread entry for the dashboard reader (see dashboard-reader.mjs).
 *
 * It answers one job at a time from the main thread: `{ id, op, dbPath, args }`.
 * Each job runs the named read (dashboard-reads.mjs) against a read-only
 * DatabaseSync connection for `dbPath`, which it opens on first use and keeps.
 * The operations starting with `__` exist only for tests and are enabled by
 * `workerData.allowTestHooks`.
 */
import { parentPort, workerData } from "node:worker_threads";
import v8 from "node:v8";
import { openReadOnlyDb, withReadHandle } from "./db.mjs";
import { READ_OPS } from "./dashboard-reads.mjs";

const connections = new Map(); // dbPath -> read-only DatabaseSync

function connectionFor(dbPath) {
	let connection = connections.get(dbPath);
	if (!connection) {
		connection = openReadOnlyDb(dbPath);
		connections.set(dbPath, connection);
	}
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
	try {
		parentPort.postMessage({ id, ok: true, value: run(op, dbPath, args) });
	} catch (err) {
		parentPort.postMessage({ id, ok: false, error: { message: String(err?.message ?? err), code: err?.code ?? null } });
	}
});

parentPort.postMessage({ type: "ready" });
