/**
 * Runs the dashboard's activity reads in a worker thread, so a slow query can never
 * hold the main event loop (and with it /health, ingest and writes).
 *
 * - One worker, started at boot, with a capped old generation (`resourceLimits`).
 *   It keeps a read-only connection per database path (dashboard-reader-worker.mjs).
 * - A job that takes longer than the timeout (30 s by default) rejects with a 503
 *   and the worker is recycled: terminated, and a fresh one started on the next read.
 *   A native query that is already running cannot be interrupted, so the old thread
 *   may keep running until that query returns; the main thread is free either way.
 * - A crashed worker is restarted at once. After `maxCrashes` crashes within the
 *   window, every read falls back to the main thread, and that is logged once.
 */
import { Worker } from "node:worker_threads";
import { READ_OPS } from "./dashboard-reads.mjs";

export const DASHBOARD_READ_TIMEOUT_MS = 30_000;
export const DASHBOARD_READER_HEAP_MB = 128;
export const DASHBOARD_READER_MAX_CRASHES = 3;
export const DASHBOARD_READER_CRASH_WINDOW_MS = 60_000;

const WORKER_URL = new URL("./dashboard-reader-worker.mjs", import.meta.url);

function readerError(code, message, statusCode) {
	return Object.assign(new Error(message), { code, statusCode });
}

/**
 * @returns {{ read(op, dbPath, args): Promise<{value, reader}>, stats(): object, close(): void }}
 *   `reader` is "worker" or "main" (the fallback).
 */
export function createDashboardReader({
	log = () => {},
	jobTimeoutMs = DASHBOARD_READ_TIMEOUT_MS,
	heapMb = DASHBOARD_READER_HEAP_MB,
	maxCrashes = DASHBOARD_READER_MAX_CRASHES,
	crashWindowMs = DASHBOARD_READER_CRASH_WINDOW_MS,
	allowTestHooks = false,
} = {}) {
	let current = null; // the live worker slot: { worker, pending, ready, retired }
	let seq = 0;
	let fallback = false;
	let closed = false;
	let announced = false;
	const crashTimes = [];
	const counters = { starts: 0, crashes: 0, timeouts: 0, workerReads: 0, mainReads: 0 };

	function start() {
		counters.starts += 1;
		const slot = { worker: null, pending: new Map(), ready: false, retired: false };
		slot.worker = new Worker(WORKER_URL, { workerData: { allowTestHooks }, resourceLimits: { maxOldGenerationSizeMb: heapMb } });
		slot.worker.unref();
		slot.worker.on("message", (msg) => {
			if (slot.retired) return;
			if (msg.type === "ready") {
				slot.ready = true;
				if (!announced) {
					announced = true;
					log("dashboard reads: worker thread ready");
				}
				return;
			}
			const job = slot.pending.get(msg.id);
			if (!job) return;
			slot.pending.delete(msg.id);
			if (msg.ok) job.resolve(msg.value);
			else job.reject(Object.assign(new Error(msg.error?.message ?? "read failed"), { code: msg.error?.code ?? null }));
		});
		slot.worker.on("error", (err) => died(slot, `error: ${err?.message ?? err}`));
		slot.worker.on("exit", (code) => died(slot, `exit code ${code}`));
		current = slot;
		return slot;
	}

	/** A worker ended on its own: reject its jobs, count the crash, restart or fall back. */
	function died(slot, reason) {
		if (slot.retired) return;
		slot.retired = true;
		if (current === slot) current = null;
		counters.crashes += 1;
		for (const job of slot.pending.values()) job.reject(readerError("worker_crashed", `dashboard reader crashed (${reason})`, 503));
		slot.pending.clear();
		const now = Date.now();
		crashTimes.push(now);
		while (crashTimes.length > 0 && now - crashTimes[0] > crashWindowMs) crashTimes.shift();
		if (crashTimes.length >= maxCrashes) {
			fallback = true;
			log(
				`dashboard reads: worker thread crashed ${crashTimes.length} times within ${Math.round(crashWindowMs / 1000)} s (${reason}); falling back to the main thread`,
			);
			return;
		}
		log(`dashboard reads: worker thread crashed (${reason}); restarting it`);
		if (!closed) start();
	}

	/** Stops a worker we are giving up on (timeout or close). Its pending jobs fail with 503. */
	function recycle(slot, reason) {
		slot.retired = true;
		if (current === slot) current = null;
		for (const job of slot.pending.values()) job.reject(readerError("worker_recycled", `dashboard reader recycled (${reason})`, 503));
		slot.pending.clear();
		slot.worker.terminate().catch(() => {});
	}

	function runOnMain(op, args) {
		counters.mainReads += 1;
		try {
			return Promise.resolve({ value: READ_OPS[op](args), reader: "main" });
		} catch (err) {
			return Promise.reject(err);
		}
	}

	/** Runs one read for the current organization; `dbPath` is that org's database file. */
	function read(op, dbPath, args) {
		if (closed) return Promise.reject(readerError("reader_closed", "dashboard reader is closed", 503));
		if (fallback) return runOnMain(op, args);
		const slot = current ?? start();
		const id = ++seq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				slot.pending.delete(id);
				counters.timeouts += 1;
				reject(readerError("dashboard_read_timeout", `dashboard read "${op}" took longer than ${jobTimeoutMs} ms`, 503));
				recycle(slot, "timeout");
			}, jobTimeoutMs);
			slot.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					counters.workerReads += 1;
					resolve({ value, reader: "worker" });
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
			slot.worker.postMessage({ id, op, dbPath, args });
		});
	}

	function stats() {
		return {
			...counters,
			fallback,
			ready: Boolean(current?.ready),
			heapMb,
			crashesInWindow: crashTimes.length,
		};
	}

	function close() {
		closed = true;
		if (current) recycle(current, "closed");
	}

	start();
	return { read, stats, close, heapMb };
}
