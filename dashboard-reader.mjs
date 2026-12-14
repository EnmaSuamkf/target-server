/**
 * Runs the dashboard's activity reads in a worker thread, so a slow query can never
 * hold the main event loop (and with it /health, ingest and writes).
 *
 * - One worker, started at boot, with a capped old generation (`resourceLimits`).
 *   It keeps a read-only connection per database file (dashboard-reader-worker.mjs).
 * - One job at a time goes to the worker; the others wait in a queue. Each read has
 *   one time budget (30 s by default): it covers the wait for a worker, and then the
 *   run itself, which starts when the worker reports that it has begun the read. So
 *   waiting behind another read is not charged to the run. A read that exceeds its
 *   budget in the queue fails with a 503, and nothing running is affected.
 * - While no worker is ready (it is starting, or the old one has not exited yet) the
 *   reads have a separate start-up budget (30 s by default) instead; their own budget
 *   begins when the worker is ready. So a slow start on a busy machine is not taken for
 *   a slow read. A worker that does not start within that budget is recycled too.
 * - A read can meet several of these waits (a recycle, a start, then the queue), but in
 *   total it waits at most its own budget plus one start-up budget (60 s by default)
 *   before it begins. After that it fails with a 503.
 * - A read that runs past its budget fails with a 503 and the worker is recycled:
 *   terminated, and queued reads go on to the next worker. No new worker starts until the
 *   terminated one has exited: a native query that is already running cannot be
 *   interrupted, so the old thread may still be busy for a while, and at most one such
 *   thread exists at a time.
 * - A crashed worker is restarted at once. After `maxCrashes` crashes within the window,
 *   reads fall back to the main thread for `fallbackMs`, and that is logged. Then the
 *   worker is tried again, with a log line.
 */
import { Worker } from "node:worker_threads";
import { READ_OPS } from "./dashboard-reads.mjs";

export const DASHBOARD_READ_TIMEOUT_MS = 30_000;
export const DASHBOARD_READER_START_TIMEOUT_MS = 30_000;
export const DASHBOARD_READER_HEAP_MB = 128;
export const DASHBOARD_READER_MAX_CRASHES = 3;
export const DASHBOARD_READER_CRASH_WINDOW_MS = 60_000;
export const DASHBOARD_READER_FALLBACK_MS = 10 * 60_000;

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
	startTimeoutMs = DASHBOARD_READER_START_TIMEOUT_MS,
	heapMb = DASHBOARD_READER_HEAP_MB,
	maxCrashes = DASHBOARD_READER_MAX_CRASHES,
	crashWindowMs = DASHBOARD_READER_CRASH_WINDOW_MS,
	fallbackMs = DASHBOARD_READER_FALLBACK_MS,
	allowTestHooks = false,
	testStartDelayMs = 0, // with allowTestHooks only: the worker takes this long to start
	now = () => Date.now(),
} = {}) {
	let current = null; // the live worker: { worker, ready, running, retired }
	let retiring = null; // a terminated worker that may still be busy
	const waiting = []; // reads not yet sent to a worker, oldest first
	let seq = 0;
	let fallback = false;
	let fallbackUntil = 0;
	let closed = false;
	let announced = false;
	const crashTimes = [];
	const counters = { starts: 0, crashes: 0, timeouts: 0, workerReads: 0, mainReads: 0 };

	/** (Re)arms a read's budget; `onExpired` runs if it is not settled in time. */
	function arm(job, budgetMs, onExpired) {
		clearTimeout(job.timer);
		job.timer = setTimeout(onExpired, budgetMs);
	}

	/**
	 * (Re)arms the wait of a read that has not begun: its own budget if a worker is ready,
	 * else the start-up one. Re-arming never extends the wait past the read's total limit.
	 */
	function armWait(job) {
		const left = Math.max(0, Math.ceil(jobTimeoutMs + startTimeoutMs - waitedMs(job)));
		arm(job, Math.min(current?.ready ? jobTimeoutMs : startTimeoutMs, left), () => expire(job));
	}

	function waitedMs(job) {
		return performance.now() - job.queuedAt;
	}

	/** Ends one read: its promise settles and its budget stops. */
	function settle(job, error, value) {
		clearTimeout(job.timer);
		if (error) {
			job.reject(error);
			return;
		}
		counters.workerReads += 1;
		job.resolve({ value, reader: "worker" });
	}

	function runOnMain(op, args) {
		counters.mainReads += 1;
		try {
			return Promise.resolve({ value: READ_OPS[op](args), reader: "main" });
		} catch (err) {
			return Promise.reject(err);
		}
	}

	function start() {
		counters.starts += 1;
		const slot = { worker: null, ready: false, running: null, retired: false };
		slot.worker = new Worker(WORKER_URL, { workerData: { allowTestHooks, testStartDelayMs }, resourceLimits: { maxOldGenerationSizeMb: heapMb } });
		slot.worker.unref();
		slot.worker.on("message", (msg) => {
			if (slot.retired) return;
			if (msg.type === "ready") {
				slot.ready = true;
				for (const queued of waiting) armWait(queued);
				if (!announced) {
					announced = true;
					log("dashboard reads: worker thread ready");
				}
				return;
			}
			const job = slot.running;
			if (!job || job.id !== msg.id) return;
			if (msg.type === "started") {
				arm(job, jobTimeoutMs, () => onTimeout(slot, job));
				return;
			}
			slot.running = null;
			if (msg.ok) settle(job, null, msg.value);
			else settle(job, Object.assign(new Error(msg.error?.message ?? "read failed"), { code: msg.error?.code ?? null }));
			dispatch();
		});
		slot.worker.on("error", (err) => died(slot, `error: ${err?.message ?? err}`));
		slot.worker.on("exit", (code) => {
			if (retiring === slot) {
				retiring = null;
				dispatch();
				return;
			}
			died(slot, `exit code ${code}`);
		});
		current = slot;
		for (const queued of waiting) armWait(queued);
		return slot;
	}

	/** A worker ended on its own: fail its running read, count the crash, restart or fall back. */
	function died(slot, reason) {
		if (slot.retired) return;
		slot.retired = true;
		if (current === slot) current = null;
		counters.crashes += 1;
		const job = slot.running;
		slot.running = null;
		if (job) settle(job, readerError("worker_crashed", `dashboard reader crashed (${reason})`, 503));
		const at = now();
		crashTimes.push(at);
		while (crashTimes.length > 0 && at - crashTimes[0] > crashWindowMs) crashTimes.shift();
		if (crashTimes.length >= maxCrashes) {
			fallback = true;
			fallbackUntil = at + fallbackMs;
			log(
				`dashboard reads: worker thread crashed ${crashTimes.length} times within ${Math.round(crashWindowMs / 1000)} s (${reason}); falling back to the main thread`,
			);
			drainToMain();
			return;
		}
		log(`dashboard reads: worker thread crashed (${reason}); restarting it`);
		dispatch();
	}

	/**
	 * Stops a worker we are giving up on. Its running read fails with a 503. Queued reads
	 * wait for the next worker with a new budget (within their total limit), since the one
	 * they waited for is gone.
	 */
	function recycle(slot, reason) {
		slot.retired = true;
		if (current === slot) current = null;
		retiring = slot;
		const job = slot.running;
		slot.running = null;
		if (job) settle(job, readerError("worker_recycled", `dashboard reader recycled (${reason})`, 503));
		for (const queued of waiting) armWait(queued);
		slot.worker.terminate().catch(() => {});
	}

	function onTimeout(slot, job) {
		if (slot.running !== job) return;
		slot.running = null;
		counters.timeouts += 1;
		const what = slot.ready ? `took longer than ${jobTimeoutMs} ms` : `got no reader thread: none was ready after ${Math.round(waitedMs(job))} ms`;
		settle(job, readerError("dashboard_read_timeout", `dashboard read "${job.op}" ${what}`, 503));
		recycle(slot, "timeout");
	}

	/** A read's budget ran out: in the queue it is a 503 for that read only; on a worker it is a timeout. */
	function expire(job) {
		if (job.slot) {
			if (job.slot.running === job) onTimeout(job.slot, job);
			return;
		}
		const at = waiting.indexOf(job);
		if (at >= 0) waiting.splice(at, 1);
		job.reject(readerError("dashboard_reader_busy", `dashboard read "${job.op}" waited ${Math.round(waitedMs(job))} ms for the reader thread`, 503));
	}

	/** Sends the next queued read to the worker, if the worker is free and no old thread is still busy. */
	function dispatch() {
		if (closed || retiring || waiting.length === 0) return;
		if (fallback) {
			drainToMain();
			return;
		}
		const slot = current ?? start();
		if (slot.running) return;
		const job = waiting.shift();
		job.slot = slot;
		slot.running = job;
		slot.worker.postMessage({ id: job.id, op: job.op, dbPath: job.dbPath, args: job.args });
	}

	/** Reads waiting for a worker run on the main thread instead (fallback). */
	function drainToMain() {
		for (const job of waiting.splice(0)) {
			clearTimeout(job.timer);
			runOnMain(job.op, job.args).then(job.resolve, job.reject);
		}
	}

	/** Runs one read for the current organization; `dbPath` is that org's database file. */
	function read(op, dbPath, args) {
		if (closed) return Promise.reject(readerError("reader_closed", "dashboard reader is closed", 503));
		if (fallback) {
			if (now() < fallbackUntil) return runOnMain(op, args);
			fallback = false;
			crashTimes.length = 0;
			log("dashboard reads: fallback window over; trying the worker thread again");
		}
		return new Promise((resolve, reject) => {
			const job = { id: ++seq, op, dbPath, args, resolve, reject, timer: null, queuedAt: performance.now(), slot: null };
			armWait(job);
			waiting.push(job);
			dispatch();
		});
	}

	function stats() {
		return {
			...counters,
			fallback,
			fallbackUntil,
			queued: waiting.length,
			retiring: Boolean(retiring),
			ready: Boolean(current?.ready),
			heapMb,
			crashesInWindow: crashTimes.length,
		};
	}

	function close() {
		closed = true;
		for (const job of waiting.splice(0)) {
			clearTimeout(job.timer);
			job.reject(readerError("reader_closed", "dashboard reader is closed", 503));
		}
		if (current) recycle(current, "closed");
	}

	start();
	return { read, stats, close, heapMb };
}
