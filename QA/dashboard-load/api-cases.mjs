#!/usr/bin/env node
/**
 * QA API cases C1–C12 for the dashboard-load workflow (D6).
 *
 * Runs against the throwaway QA server on http://127.0.0.1:8990, started by the pipeline
 * with `npm run start:qa-load` and the QA environment, on the synthetic database that
 * make-db.mjs built (its manifest is read from /tmp/target-server-load-8990.manifest.json).
 *
 * Prints one `PASS Cn <summary>` / `FAIL Cn: <reason>` line per case and a final
 * `SUMMARY passed=N failed=M`. Writes QA/dashboard-load/api-results.json. Exits 0 only
 * when all twelve cases pass, 1 on any failure, and 2 when it refuses to run.
 *
 * Every record it creates is named with the `QA-` prefix and a run suffix. At the end it
 * deletes the QA user and role through the API; QA workflows and instances have no delete
 * route and die with the /tmp database (the report says so).
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 node QA/dashboard-load/api-cases.mjs
 *
 * Only Node ≥ 24 built-ins are used. The script does not start, stop or write to the server
 * other than through its API.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

// --- Safety: one host only ---------------------------------------------------

const REQUIRED_BASE = "http://127.0.0.1:8990";
if (process.env.QA_BASE_URL !== REQUIRED_BASE) {
	console.error(
		`api-cases.mjs: refusing to run — QA_BASE_URL must be exactly ${REQUIRED_BASE} (got ${JSON.stringify(process.env.QA_BASE_URL ?? null)}). ` +
			"This script only ever talks to the throwaway QA server.",
	);
	process.exit(2);
}
const ORIGIN = new URL(REQUIRED_BASE).origin;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const RESULTS_PATH = path.join(HERE, "api-results.json");
const DB_PATH = process.env.TARGET_SERVER_DB ?? "/tmp/target-server-load-8990.db";
const MANIFEST_PATH = `${DB_PATH.replace(/\.db$/, "")}.manifest.json`;
const LOG_PATH = "/tmp/target-serve/8990.log";
const MAIL_OUTBOX = path.join(REPO_ROOT, ".mail-outbox");

const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";
const INGEST_TOKEN = "qa-ingest-8990";

const DAY = 86_400_000;
const MB = 1024 * 1024;

if (!fs.existsSync(MANIFEST_PATH)) {
	console.error(`api-cases.mjs: refusing to run — no manifest at ${MANIFEST_PATH}. Run the QA load database step first.`);
	process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));

const SUFFIX = Date.now().toString(36);
const started = new Date().toISOString();
const notes = [];
const created = { role: null, user: null, qaInstance: SUFFIX ? `QA-inst-${SUFFIX}` : null, workflows: [] };
const samples = { c1: [], c9: [] };
const measurements = {};

const note = (text) => {
	notes.push(text);
	console.log(`# ${text}`);
};

// --- HTTP ----------------------------------------------------------------------

/** One request to the QA server. Refuses any URL outside the QA origin. */
async function call(method, pathname, { cookie = null, bearer = null, body, headers = {}, timeoutMs = 30_000 } = {}) {
	const url = new URL(pathname, REQUIRED_BASE);
	if (url.origin !== ORIGIN) throw new Error(`refusing to call ${url.origin}`);
	const h = { accept: "application/json", ...headers };
	if (body !== undefined) h["content-type"] = "application/json";
	if (cookie) h.cookie = cookie;
	if (bearer) h.authorization = `Bearer ${bearer}`;
	const begun = performance.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(url, {
			method,
			headers: h,
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: "manual",
			signal: controller.signal,
		});
		const text = await res.text();
		let json = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null;
		}
		return { status: res.status, headers: res.headers, text, json, ms: performance.now() - begun, setCookies: res.headers.getSetCookie?.() ?? [], error: null };
	} catch (err) {
		return {
			status: 0,
			headers: new Headers(),
			text: "",
			json: null,
			ms: performance.now() - begun,
			setCookies: [],
			error: err?.name === "AbortError" ? "timeout" : String(err?.cause?.code ?? err?.message ?? err),
		};
	} finally {
		clearTimeout(timer);
	}
}

/** Name=value pairs from Set-Cookie headers, later values winning. */
function cookieHeader(...lists) {
	const jar = new Map();
	for (const list of lists) {
		for (const raw of list) {
			const pair = raw.split(";")[0];
			const eq = pair.indexOf("=");
			if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
		}
	}
	return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** Signs in and picks the first organization when the server asks for one. */
async function signIn(email, password) {
	const first = await call("POST", "/api/auth/login", { body: { email, password } });
	if (first.status !== 200) return { ok: false, reason: `login HTTP ${first.status}`, cookie: "" };
	if (first.json?.selectOrg && Array.isArray(first.json.organizations) && first.json.organizations[0]) {
		const cookie = cookieHeader(first.setCookies);
		const pick = await call("POST", "/api/auth/select-org", {
			cookie,
			body: { org_id: first.json.organizations[0].id, token: first.json.selectToken },
		});
		if (pick.status !== 200) return { ok: false, reason: `select-org HTTP ${pick.status}`, cookie: "" };
		return { ok: true, cookie: cookieHeader([...first.setCookies], pick.setCookies) };
	}
	return { ok: true, cookie: cookieHeader(first.setCookies) };
}

let adminCookie = "";

/** Activity-endpoint sample: the uncached body and the headers the cache sets. */
const activity = (r) => ({ status: r.status, etag: r.headers.get("etag"), cache: r.headers.get("x-target-cache"), reader: r.headers.get("x-target-reader") });

/** A `QA-` ingest batch for the QA instance; returns the server's accepted count. */
async function ingest(events, { instanceId = created.qaInstance, user = `QA-user-${SUFFIX}` } = {}) {
	const batch = {
		batch_id: `${instanceId}-${randomUUID()}`,
		instance_id: instanceId,
		version: "0.9.0-qa",
		schema_version: 1,
		sent_at: new Date().toISOString(),
		user: { display_name: user },
		events,
	};
	const r = await call("POST", "/ingest", { bearer: INGEST_TOKEN, body: batch });
	return { status: r.status, accepted: Array.isArray(r.json?.accepted) ? r.json.accepted.length : -1, rejected: r.json?.rejected ?? [], ms: r.ms };
}

const evId = (tag) => `QA-${tag}-${SUFFIX}-${randomUUID().slice(0, 8)}`;

// --- Log and health ---------------------------------------------------------------

function logHas(text) {
	try {
		return fs.readFileSync(LOG_PATH, "utf8").includes(text);
	} catch {
		return false;
	}
}

/** Samples /health every 200 ms on a fixed schedule until stopped. */
function startHealthSampler(into) {
	let stopped = false;
	const t0 = performance.now();
	const loop = (async () => {
		for (let k = 0; !stopped; k += 1) {
			const r = await call("GET", "/health", { timeoutMs: 5000 });
			into.push({ atMs: Math.round(performance.now() - t0), ms: r.ms, status: r.status, error: r.error });
			const wait = t0 + (k + 1) * 200 - performance.now();
			if (wait > 0) await sleep(wait);
		}
	})();
	return async () => {
		stopped = true;
		await loop;
	};
}

function percentile(values, p) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// --- Cases ------------------------------------------------------------------------

const sampledIds = manifest.sampled.map((s) => s.workflowId);

async function c1() {
	const stopSampling = startHealthSampler(samples.c1);
	const begun = performance.now();
	let sawRetention = logHas("[target-server] retention:");
	while (!sawRetention && performance.now() - begun < 180_000) {
		await sleep(500);
		sawRetention = logHas("[target-server] retention:");
	}
	const waited = performance.now() - begun;
	if (waited < 3000) await sleep(3000 - waited);
	await stopSampling();

	const planCounts = [];
	for (const id of sampledIds.slice(0, 10)) {
		const r = await call("GET", `/api/events?kind=workflow.plan&workflow=${id}&limit=1000`, { cookie: adminCookie });
		planCounts.push({ workflowId: id, count: Array.isArray(r.json?.events) ? r.json.events.length : null, status: r.status });
	}
	const now = Date.now();
	const old = await call("GET", `/api/events?kind=heartbeat&to=${encodeURIComponent(new Date(now - 30 * DAY - 3_600_000).toISOString())}&limit=1000`, { cookie: adminCookie });
	const recent = await call("GET", `/api/events?kind=heartbeat&from=${encodeURIComponent(new Date(now - 29 * DAY).toISOString())}&limit=1000`, { cookie: adminCookie });
	const walBytes = fs.existsSync(`${DB_PATH}-wal`) ? fs.statSync(`${DB_PATH}-wal`).size : 0;
	const oldCount = old.json?.events?.length ?? -1;
	const recentCount = recent.json?.events?.length ?? -1;
	measurements.c1 = {
		retentionLogLine: sawRetention,
		waitedMs: Math.round(waited),
		planCounts,
		heartbeatsOlderThan30dPlus1h: oldCount,
		heartbeatsSince29d: recentCount,
		walBytes,
		healthSamples: samples.c1.length,
	};
	const badPlans = planCounts.filter((p) => p.count !== 1);
	const pass = sawRetention && badPlans.length === 0 && oldCount === 0 && recentCount > 0 && walBytes < 64 * MB;
	return {
		pass,
		summary: `boot retention ran; one plan per sampled workflow; heartbeats past 30 days gone; WAL ${(walBytes / MB).toFixed(1)} MB`,
		reason: [
			!sawRetention && "no `[target-server] retention:` line in the server log within 180 s",
			badPlans.length && `plan count != 1 for ${badPlans.map((p) => `${p.workflowId}=${p.count}`).join(", ")}`,
			oldCount !== 0 && `heartbeats older than 30 d + 1 h: ${oldCount} (expected 0)`,
			recentCount <= 0 && "no heartbeats in the last 29 days",
			walBytes >= 64 * MB && `-wal is ${(walBytes / MB).toFixed(1)} MB (limit 64 MB)`,
		]
			.filter(Boolean)
			.join("; "),
	};
}

function c2() {
	const all = [...samples.c1, ...samples.c9];
	const ok = all.filter((s) => s.status === 200 && !s.error).map((s) => s.ms);
	const errors = all.length - ok.length;
	const p95 = percentile(ok, 95);
	const max = ok.length ? Math.max(...ok) : null;
	measurements.c2 = { samples: all.length, errors, p95Ms: p95 === null ? null : Math.round(p95), maxMs: max === null ? null : Math.round(max) };
	const pass = all.length > 0 && errors === 0 && p95 !== null && p95 < 300 && max < 1000;
	return {
		pass,
		summary: `/health p95 ${measurements.c2.p95Ms} ms, max ${measurements.c2.maxMs} ms over ${all.length} samples, ${errors} errors`,
		reason: [all.length === 0 && "no /health samples", errors && `${errors} /health samples failed`, p95 !== null && p95 >= 300 && `p95 ${Math.round(p95)} ms >= 300`, max >= 1000 && `max ${Math.round(max)} ms >= 1000`]
			.filter(Boolean)
			.join("; "),
	};
}

async function c3() {
	const r = await call("GET", "/api/stats", { cookie: adminCookie });
	const body = r.json ?? {};
	const byKindSum = (body.byKind ?? []).reduce((sum, k) => sum + k.count, 0);
	const agents = [...(body.agents ?? [])].sort();
	const sandboxes = [...(body.sandboxes ?? [])].sort();
	const wantAgents = [...manifest.agents].sort();
	const wantSandboxes = [...manifest.sandboxes].sort();
	measurements.c3 = { status: r.status, totalEvents: body.totalEvents, byKindSum, agents, sandboxes, totalInstances: body.totalInstances };
	const pass =
		r.status === 200 &&
		byKindSum === body.totalEvents &&
		JSON.stringify(agents) === JSON.stringify(wantAgents) &&
		JSON.stringify(sandboxes) === JSON.stringify(wantSandboxes) &&
		body.totalInstances === manifest.totalInstances;
	return {
		pass,
		summary: `byKind sums to totalEvents (${body.totalEvents}); agents and sandboxes match the manifest; ${body.totalInstances} instances`,
		reason: [
			r.status !== 200 && `GET /api/stats → ${r.status}`,
			byKindSum !== body.totalEvents && `byKind sums to ${byKindSum}, totalEvents is ${body.totalEvents}`,
			JSON.stringify(agents) !== JSON.stringify(wantAgents) && `agents ${JSON.stringify(agents)} != manifest ${JSON.stringify(wantAgents)}`,
			JSON.stringify(sandboxes) !== JSON.stringify(wantSandboxes) && `sandboxes ${JSON.stringify(sandboxes)} != manifest ${JSON.stringify(wantSandboxes)}`,
			body.totalInstances !== manifest.totalInstances && `totalInstances ${body.totalInstances} != manifest ${manifest.totalInstances}`,
		]
			.filter(Boolean)
			.join("; "),
	};
}

async function c4() {
	const p0 = await call("GET", "/api/workflows?limit=25&offset=0", { cookie: adminCookie });
	const p1 = await call("GET", "/api/workflows?limit=25&offset=25", { cookie: adminCookie });
	const rows0 = p0.json?.workflows ?? [];
	const rows1 = p1.json?.workflows ?? [];
	const ids0 = new Set(rows0.map((w) => w.workflowId));
	const overlap = rows1.filter((w) => ids0.has(w.workflowId)).length;
	const ordered = (rows) => rows.every((w, i) => i === 0 || rows[i - 1].lastActivityAt >= w.lastActivityAt);
	const sameTotal = p0.json?.total === manifest.workflowCount && p1.json?.total === manifest.workflowCount;
	const mismatches = [];
	for (const want of manifest.sampled) {
		const d = await call("GET", `/api/workflows/${want.workflowId}`, { cookie: adminCookie });
		const got = d.json?.workflow ?? {};
		for (const field of ["name", "agent", "sandbox", "image", "status"]) {
			if (got[field] !== want[field]) mismatches.push(`${want.workflowId}.${field}: ${JSON.stringify(got[field])} != ${JSON.stringify(want[field])}`);
		}
	}
	measurements.c4 = { page0: rows0.length, page1: rows1.length, total: p0.json?.total, overlap, orderedPage0: ordered(rows0), orderedPage1: ordered(rows1), sampledChecked: manifest.sampled.length, mismatches: mismatches.length };
	const pass = rows0.length === 25 && rows1.length === 25 && overlap === 0 && ordered(rows0) && ordered(rows1) && sameTotal && mismatches.length === 0;
	return {
		pass,
		summary: `two pages of 25, no overlap, newest first; total ${p0.json?.total}; ${manifest.sampled.length} sampled workflows match the manifest`,
		reason: [
			(rows0.length !== 25 || rows1.length !== 25) && `pages hold ${rows0.length} and ${rows1.length} rows (expected 25 and 25)`,
			overlap && `${overlap} workflows appear on both pages`,
			(!ordered(rows0) || !ordered(rows1)) && "rows are not ordered by lastActivityAt descending",
			!sameTotal && `total ${p0.json?.total}/${p1.json?.total} != manifest ${manifest.workflowCount}`,
			mismatches.length && mismatches.slice(0, 5).join("; "),
		]
			.filter(Boolean)
			.join("; "),
	};
}

async function c5() {
	const wfId = `QA-wf-c5-${SUFFIX}`;
	created.workflows.push(wfId);
	const write = await ingest([{ id: evId("c5"), kind: "workflow.created", workflow_id: wfId, created_at: new Date().toISOString(), data: { name: `QA-c5 ${SUFFIX}`, agent: "claude-code", sandbox: "docker", image: "node:24-bookworm" } }]);
	const sampledId = sampledIds[0];
	// Each read is the first one after a write (uncached) and then an immediate repeat (cached).
	const measure = async (name, pathname, limitMs) => {
		await ingest([{ id: evId(`c5-${name}`), kind: "step.note.added", workflow_id: wfId, created_at: new Date().toISOString(), data: { step_id: "s1", note_id: `n-${name}`, content: "c5", theme: "neutral", source: "operator" } }]);
		const first = await call("GET", pathname, { cookie: adminCookie });
		const repeat = await call("GET", pathname, { cookie: adminCookie });
		return { uncachedMs: Math.round(first.ms), uncachedHeader: first.headers.get("x-target-cache"), cachedMs: Math.round(repeat.ms), cachedHeader: repeat.headers.get("x-target-cache"), limitUncachedMs: limitMs };
	};
	const timings = {
		stats: await measure("stats", "/api/stats", 500),
		list: await measure("list", "/api/workflows?limit=25&offset=0", 500),
		detail: await measure("detail", `/api/workflows/${sampledId}`, 300),
	};
	measurements.c5 = { write: write.status, timings };
	const failures = [];
	if (write.accepted !== 1) failures.push(`ingest accepted ${write.accepted}`);
	for (const [name, t] of Object.entries(timings)) {
		if (t.uncachedMs >= t.limitUncachedMs) failures.push(`${name} uncached ${t.uncachedMs} ms >= ${t.limitUncachedMs}`);
		if (t.uncachedHeader !== "miss") failures.push(`${name} first read after a write was ${t.uncachedHeader}, not miss`);
		if (t.cachedMs >= 50) failures.push(`${name} cached ${t.cachedMs} ms >= 50`);
		if (t.cachedHeader !== "hit") failures.push(`${name} repeat read was ${t.cachedHeader}, not hit`);
	}
	return {
		pass: failures.length === 0,
		summary: `after an ingest: stats ${timings.stats.uncachedMs} ms, list ${timings.list.uncachedMs} ms, detail ${timings.detail.uncachedMs} ms (uncached); cached ${timings.stats.cachedMs}/${timings.list.cachedMs}/${timings.detail.cachedMs} ms with hit`,
		reason: failures.join("; "),
	};
}

async function c6() {
	const a = await call("GET", "/api/stats", { cookie: adminCookie });
	const etag1 = a.headers.get("etag");
	const b = await call("GET", "/api/stats", { cookie: adminCookie, headers: { "if-none-match": etag1 ?? "" } });
	const write = await ingest([{ id: evId("c6"), kind: "heartbeat", created_at: new Date().toISOString(), data: { uptime_s: 1 } }]);
	const c = await call("GET", "/api/stats", { cookie: adminCookie });
	const etag2 = c.headers.get("etag");
	measurements.c6 = { firstStatus: a.status, etag1, notModifiedStatus: b.status, notModifiedBodyBytes: b.text.length, afterWriteStatus: c.status, etag2 };
	const pass = a.status === 200 && Boolean(etag1) && b.status === 304 && b.text.length === 0 && write.accepted === 1 && c.status === 200 && Boolean(etag2) && etag2 !== etag1;
	return {
		pass,
		summary: "If-None-Match → 304 with an empty body; after an ingest → 200 with a new ETag",
		reason: [a.status !== 200 && `first GET ${a.status}`, !etag1 && "no ETag on first response", (b.status !== 304 || b.text.length) && `If-None-Match gave ${b.status} with ${b.text.length} bytes`, c.status !== 200 && `post-ingest GET ${c.status}`, etag2 === etag1 && "ETag did not change after the ingest"]
			.filter(Boolean)
			.join("; "),
	};
}

async function c7() {
	const wfId = `QA-wf-c7-${SUFFIX}`;
	created.workflows.push(wfId);
	const events = [
		{ id: evId("c7a"), kind: "workflow.created", workflow_id: wfId, created_at: new Date().toISOString(), data: { name: `QA-c7 ${SUFFIX}`, agent: "claude-code", sandbox: "host" } },
		{ id: evId("c7b"), kind: "step.added", workflow_id: wfId, created_at: new Date().toISOString(), data: { step_id: "s1", order_index: 0, description: "QA step" } },
		{ id: evId("c7c"), kind: "step.started", workflow_id: wfId, created_at: new Date().toISOString(), data: { step_id: "s1", order_index: 0 } },
		{ id: evId("c7d"), kind: "step.done", workflow_id: wfId, created_at: new Date().toISOString(), data: { step_id: "s1", order_index: 0 } },
	];
	const before = await call("GET", "/api/stats", { cookie: adminCookie });
	const write = await ingest(events);
	const after = await call("GET", "/api/stats", { cookie: adminCookie });
	const list = await call("GET", "/api/workflows?limit=25&offset=0", { cookie: adminCookie });
	const grew = (after.json?.totalEvents ?? NaN) - (before.json?.totalEvents ?? NaN);
	const first = list.json?.workflows?.[0]?.workflowId ?? null;
	measurements.c7 = { ingested: events.length, accepted: write.accepted, totalEventsBefore: before.json?.totalEvents, totalEventsAfter: after.json?.totalEvents, grew, firstWorkflow: first };
	const pass = write.accepted === events.length && grew === events.length && first === wfId;
	return {
		pass,
		summary: `ingested QA workflow is first in the list; totalEvents grew by exactly ${events.length}`,
		reason: [write.accepted !== events.length && `accepted ${write.accepted} of ${events.length}`, grew !== events.length && `totalEvents grew by ${grew}, expected ${events.length}`, first !== wfId && `first row is ${first}, expected ${wfId}`]
			.filter(Boolean)
			.join("; "),
	};
}

async function c8() {
	const write = await ingest([{ id: evId("c8"), kind: "heartbeat", created_at: new Date().toISOString(), data: { uptime_s: 2 } }]);
	const responses = await Promise.all(Array.from({ length: 20 }, () => call("GET", "/api/stats", { cookie: adminCookie })));
	const statuses = responses.map((r) => r.status);
	const caches = responses.map((r) => r.headers.get("x-target-cache"));
	const bodies = new Set(responses.map((r) => r.text));
	const misses = caches.filter((c) => c === "miss").length;
	const allowed = caches.every((c) => c === "miss" || c === "hit" || c === "coalesced");
	measurements.c8 = { ingestAccepted: write.accepted, statuses: [...new Set(statuses)], caches: Object.fromEntries(caches.reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map())), distinctBodies: bodies.size };
	const pass = write.accepted === 1 && statuses.every((s) => s === 200) && bodies.size === 1 && misses === 1 && allowed;
	return {
		pass,
		summary: `20 concurrent requests after an ingest: one miss, ${caches.filter((c) => c !== "miss").length} hit or coalesced, one body`,
		reason: [statuses.some((s) => s !== 200) && `statuses ${[...new Set(statuses)].join(",")}`, bodies.size !== 1 && `${bodies.size} distinct bodies`, misses !== 1 && `${misses} misses, expected 1`, !allowed && "unexpected X-Target-Cache value"]
			.filter(Boolean)
			.join("; "),
	};
}

async function c9() {
	const stopSampling = startHealthSampler(samples.c9);
	const DURATION = 60_000;
	const deadline = performance.now() + DURATION;
	const statusCounts = {};
	const tally = { requests: 0, fiveXx: 0, networkErrors: 0, polls: 0, perEndpointMaxMs: {} };
	const sampledId = sampledIds[0];
	const endpoints = ["/api/stats", "/api/instances", "/api/users", "/api/events?limit=80", "/api/workflows?limit=25&offset=0", "/api/workflows/names", `/api/workflows/${sampledId}`];
	const dashboard = async () => {
		while (performance.now() < deadline) {
			const results = await Promise.all(endpoints.map((p) => call("GET", p, { cookie: adminCookie })));
			tally.polls += 1;
			results.forEach((r, i) => {
				tally.requests += 1;
				statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
				if (r.status >= 500) tally.fiveXx += 1;
				if (r.error) tally.networkErrors += 1;
				tally.perEndpointMaxMs[endpoints[i]] = Math.max(tally.perEndpointMaxMs[endpoints[i]] ?? 0, Math.round(r.ms));
			});
			await sleep(4000);
		}
	};
	const ingestBatches = [];
	const writer = async () => {
		while (performance.now() < deadline) {
			const events = Array.from({ length: 10 }, (_, i) => ({ id: evId(`c9-${i}`), kind: "heartbeat", created_at: new Date().toISOString(), data: { uptime_s: 60, load: i } }));
			ingestBatches.push(await ingest(events));
			await sleep(5000);
		}
	};
	await Promise.all([...Array.from({ length: 5 }, dashboard), writer()]);
	await stopSampling();
	const accepted = ingestBatches.filter((b) => b.status === 200 && b.accepted === 10).length;
	measurements.c9 = { durationMs: DURATION, dashboards: 5, polls: tally.polls, requests: tally.requests, statusCounts, fiveXx: tally.fiveXx, networkErrors: tally.networkErrors, ingestBatches: ingestBatches.length, ingestBatchesAccepted: accepted, perEndpointMaxMs: tally.perEndpointMaxMs };
	const pass = tally.fiveXx === 0 && tally.networkErrors === 0 && tally.polls >= 5 * 5 && accepted === ingestBatches.length && ingestBatches.length >= 10;
	return {
		pass,
		summary: `5 dashboards for 60 s with ${ingestBatches.length} ingest batches: ${tally.requests} requests, no 5xx, no network errors`,
		reason: [tally.fiveXx && `${tally.fiveXx} responses were 5xx`, tally.networkErrors && `${tally.networkErrors} network errors`, tally.polls < 25 && `only ${tally.polls} polls`, accepted !== ingestBatches.length && `${ingestBatches.length - accepted} ingest batches not fully accepted`]
			.filter(Boolean)
			.join("; "),
	};
}

async function c10() {
	const wfId = `QA-wf-c10-${SUFFIX}`;
	created.workflows.push(wfId);
	const stepsOf = (n, tag) => Array.from({ length: n }, (_, i) => ({ step_id: `${tag}-${i + 1}`, order_index: i, kind: "command", description: `${tag} step ${i + 1}`, status: "pending" }));
	const planWith = (steps, status = "running") => ({ name: `QA-c10 ${SUFFIX}`, status, steps });
	const created1 = await ingest([{ id: evId("c10w"), kind: "workflow.created", workflow_id: wfId, created_at: new Date().toISOString(), data: { name: `QA-c10 ${SUFFIX}`, agent: "claude-code", sandbox: "docker", image: "node:24-bookworm" } }]);
	const planA = stepsOf(2, "a");
	const planB = stepsOf(3, "b");
	const planC = stepsOf(4, "c");
	const idA = evId("c10pa");
	const idB = evId("c10pb");
	const idC = evId("c10pc");
	const planWrites = [];
	for (const [id, steps] of [[idA, planA], [idB, planB], [idC, planC]]) {
		planWrites.push((await ingest([{ id, kind: "workflow.plan", workflow_id: wfId, created_at: new Date().toISOString(), data: planWith(steps) }])).accepted);
		await sleep(5);
	}
	const plans = await call("GET", `/api/events?kind=workflow.plan&workflow=${wfId}&limit=1000`, { cookie: adminCookie });
	const planIds = (plans.json?.events ?? []).map((e) => e.id);
	const newestSteps = (plans.json?.events?.[0]?.data?.steps ?? []).map((s) => s.step_id).sort();
	const detail = await call("GET", `/api/workflows/${wfId}`, { cookie: adminCookie });
	const shown = (detail.json?.steps ?? []).map((s) => s.stepId).sort();
	const invalid = await ingest([{ id: evId("c10bad"), kind: "workflow.plan", workflow_id: wfId, created_at: new Date().toISOString(), data: { name: `QA-c10 ${SUFFIX}`, status: "failed" } }]);
	const afterInvalid = await call("GET", `/api/events?kind=workflow.plan&workflow=${wfId}&limit=1000`, { cookie: adminCookie });
	const detailAfter = await call("GET", `/api/workflows/${wfId}`, { cookie: adminCookie });
	const shownAfter = (detailAfter.json?.steps ?? []).map((s) => s.stepId).sort();
	const wantSteps = planC.map((s) => s.step_id).sort();
	const keptC = (afterInvalid.json?.events ?? []).some((e) => e.id === idC);
	measurements.c10 = {
		created: created1.accepted,
		planWrites,
		planEventsAfterThree: planIds.length,
		newestStepIds: newestSteps,
		detailStepIds: shown,
		invalidAccepted: invalid.accepted,
		planEventsAfterInvalid: (afterInvalid.json?.events ?? []).length,
		detailStepIdsAfterInvalid: shownAfter,
	};
	const pass =
		created1.accepted === 1 &&
		planWrites.every((n) => n === 1) &&
		planIds.length === 1 &&
		planIds[0] === idC &&
		JSON.stringify(newestSteps) === JSON.stringify(wantSteps) &&
		JSON.stringify(shown) === JSON.stringify(wantSteps) &&
		invalid.accepted === 1 &&
		keptC &&
		JSON.stringify(shownAfter) === JSON.stringify(wantSteps);
	return {
		pass,
		summary: "three plans ingested → one plan kept (the newest) and the detail shows its steps; a plan without steps leaves it in place",
		reason: [
			planIds.length !== 1 && `${planIds.length} plan events after three ingests, expected 1`,
			planIds.length === 1 && planIds[0] !== idC && "the kept plan is not the newest",
			JSON.stringify(shown) !== JSON.stringify(wantSteps) && `detail steps ${JSON.stringify(shown)} != newest ${JSON.stringify(wantSteps)}`,
			!keptC && "the previous plan was removed by the step-less plan",
			JSON.stringify(shownAfter) !== JSON.stringify(wantSteps) && "detail changed after the step-less plan",
		]
			.filter(Boolean)
			.join("; "),
	};
}

async function c11() {
	const roleName = `QA-scope-own-${SUFFIX}`;
	const role = await call("POST", "/api/auth/roles", { cookie: adminCookie, body: { name: roleName, permissions: ["activity.read.own"] } });
	const roleId = role.json?.role?.id ?? null;
	if (!roleId) return { pass: false, summary: "", reason: `could not create role (${role.status})` };
	created.role = { id: roleId, name: roleName };
	const email = `qa-scope-${SUFFIX}@example.com`;
	const password = `QA-pass-${SUFFIX}-1`;
	const invited = await call("POST", "/api/auth/users", { cookie: adminCookie, body: { email, role_id: roleId, activation: { password: true, google: false } } });
	const userId = invited.json?.user?.id ?? null;
	if (!userId) return { pass: false, summary: "", reason: `could not invite the QA user (${invited.status})` };
	created.user = { id: userId, email };
	let setupUrl = invited.json?.invite?.setupUrl ?? null;
	if (!setupUrl) setupUrl = findSetupUrl(email, Date.now() - 60_000);
	const token = /setup\?token=([0-9a-f]{64})/i.exec(setupUrl ?? "")?.[1] ?? null;
	if (!token) return { pass: false, summary: "", reason: "no setup link for the QA user (no invite URL and no mail in the outbox)" };
	const setup = await call("POST", "/api/auth/setup", { body: { token, password } });
	if (setup.status !== 200) return { pass: false, summary: "", reason: `setup HTTP ${setup.status}` };
	const own = await signIn(email, password);
	if (!own.ok) return { pass: false, summary: "", reason: `QA user sign-in: ${own.reason}` };

	const adminFirst = await call("GET", "/api/stats", { cookie: adminCookie });
	const ownStats = await call("GET", "/api/stats", { cookie: own.cookie });
	const ownList = await call("GET", "/api/workflows?limit=25&offset=0", { cookie: own.cookie });
	const adminAgain = await call("GET", "/api/stats", { cookie: adminCookie });
	measurements.c11 = {
		adminEtag: adminFirst.headers.get("etag"),
		ownEtag: ownStats.headers.get("etag"),
		adminTotalEvents: adminFirst.json?.totalEvents,
		ownTotalEvents: ownStats.json?.totalEvents,
		ownTotalInstances: ownStats.json?.totalInstances,
		ownWorkflowTotal: ownList.json?.total,
		adminAgainCache: adminAgain.headers.get("x-target-cache"),
		adminAgainSameEtag: adminAgain.headers.get("etag") === adminFirst.headers.get("etag"),
	};
	const pass =
		adminFirst.status === 200 &&
		ownStats.status === 200 &&
		ownStats.json?.totalEvents === 0 &&
		ownStats.json?.totalInstances === 0 &&
		ownList.json?.total === 0 &&
		adminFirst.headers.get("etag") !== ownStats.headers.get("etag") &&
		adminAgain.text === adminFirst.text;
	return {
		pass,
		summary: `own-scope account sees 0 events, 0 instances and 0 workflows; ETags differ; the admin's cached body is unchanged`,
		reason: [
			ownStats.json?.totalEvents !== 0 && `own scope totalEvents ${ownStats.json?.totalEvents}`,
			ownStats.json?.totalInstances !== 0 && `own scope totalInstances ${ownStats.json?.totalInstances}`,
			ownList.json?.total !== 0 && `own scope workflow total ${ownList.json?.total}`,
			adminFirst.headers.get("etag") === ownStats.headers.get("etag") && "own and admin ETags are equal",
			adminAgain.text !== adminFirst.text && "the admin's response changed after the own-scope request",
		]
			.filter(Boolean)
			.join("; "),
	};
}

/** The newest mail to `email` in the outbox that carries a setup link, if any. */
function findSetupUrl(email, notBefore) {
	if (!fs.existsSync(MAIL_OUTBOX)) return null;
	const files = fs
		.readdirSync(MAIL_OUTBOX)
		.filter((f) => f.endsWith(".eml"))
		.map((f) => ({ f, mtime: fs.statSync(path.join(MAIL_OUTBOX, f)).mtimeMs }))
		.filter((x) => x.mtime >= notBefore)
		.sort((a, b) => b.mtime - a.mtime);
	for (const { f } of files) {
		const text = fs.readFileSync(path.join(MAIL_OUTBOX, f), "utf8");
		const to = /^To:\s*(.+)$/im.exec(text)?.[1]?.trim().toLowerCase();
		if (to === email.toLowerCase()) {
			const m = /https?:\/\/[^\s"'<>]*\/setup\?token=[0-9a-f]{64}/i.exec(text);
			if (m) return m[0];
		}
	}
	return null;
}

async function c12() {
	const stats = await call("GET", "/api/stats", { cookie: adminCookie });
	const list = await call("GET", "/api/workflows?limit=25&offset=0", { cookie: adminCookie });
	const ready = logHas("dashboard reads: worker thread ready");
	measurements.c12 = { statsReader: stats.headers.get("x-target-reader"), listReader: list.headers.get("x-target-reader"), workerReadyLogged: ready };
	const pass = stats.headers.get("x-target-reader") === "worker" && list.headers.get("x-target-reader") === "worker" && ready;
	return {
		pass,
		summary: "activity responses come from the reader thread; the boot log says the worker is ready",
		reason: [stats.headers.get("x-target-reader") !== "worker" && `stats X-Target-Reader ${stats.headers.get("x-target-reader")}`, list.headers.get("x-target-reader") !== "worker" && `list X-Target-Reader ${list.headers.get("x-target-reader")}`, !ready && "no `dashboard reads: worker thread ready` in the server log"]
			.filter(Boolean)
			.join("; "),
	};
}

// --- Cleanup ---------------------------------------------------------------------

async function cleanup() {
	const leftovers = [];
	if (created.user) {
		const r = await call("DELETE", `/api/auth/users/${created.user.id}`, { cookie: adminCookie });
		if (r.status >= 300) leftovers.push(`QA user ${created.user.email} (${created.user.id}): DELETE → ${r.status}`);
	}
	if (created.role) {
		const r = await call("DELETE", `/api/auth/roles/${created.role.id}`, { cookie: adminCookie });
		if (r.status >= 300) leftovers.push(`QA role ${created.role.name} (${created.role.id}): DELETE → ${r.status}`);
	}
	if (created.workflows.length) leftovers.push(`QA workflows ${created.workflows.join(", ")}: no delete route, they die with the /tmp database`);
	leftovers.push(`QA instance ${created.qaInstance}: no delete route, dies with the /tmp database`);
	return leftovers;
}

// --- Runner ------------------------------------------------------------------------

async function main() {
	const cases = {};
	const run = async (id, fn) => {
		console.log(`# running ${id}`);
		const t0 = performance.now();
		try {
			const r = await fn();
			cases[id] = { ...r, ms: Math.round(performance.now() - t0) };
		} catch (err) {
			cases[id] = { pass: false, summary: "", reason: `threw: ${err?.message ?? err}`, ms: Math.round(performance.now() - t0) };
		}
	};

	const login = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
	if (!login.ok) {
		console.log(`FAIL C1: admin sign-in failed (${login.reason})`);
		process.exitCode = 1;
		return finish(cases, []);
	}
	adminCookie = login.cookie;

	await run("C1", c1);
	await run("C3", c3);
	await run("C4", c4);
	await run("C5", c5);
	await run("C6", c6);
	await run("C7", c7);
	await run("C8", c8);
	await run("C9", c9);
	cases.C2 = { ...c2(), ms: 0 };
	await run("C10", c10);
	await run("C11", c11);
	await run("C12", c12);
	const leftovers = await cleanup();
	return finish(cases, leftovers);
}

function finish(cases, leftovers) {
	const ids = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11", "C12"];
	let passed = 0;
	let failed = 0;
	for (const id of ids) {
		const c = cases[id];
		if (!c) {
			failed += 1;
			console.log(`FAIL ${id}: case did not run`);
			continue;
		}
		if (c.pass) {
			passed += 1;
			console.log(`PASS ${id} ${c.summary}`);
		} else {
			failed += 1;
			console.log(`FAIL ${id}: ${c.reason || "failed"}`);
		}
	}
	console.log(`SUMMARY passed=${passed} failed=${failed}`);
	const out = {
		suite: "dashboard-load C1–C12",
		baseUrl: REQUIRED_BASE,
		manifest: MANIFEST_PATH,
		suffix: SUFFIX,
		startedAt: started,
		finishedAt: new Date().toISOString(),
		summary: { passed, failed },
		cases: Object.fromEntries(ids.map((id) => [id, cases[id] ? { pass: cases[id].pass, summary: cases[id].summary, reason: cases[id].reason, ms: cases[id].ms } : { pass: false, reason: "did not run" }])),
		measurements,
		health: { c1: samples.c1.length, c9: samples.c9.length },
		created,
		leftovers,
		notes,
	};
	fs.writeFileSync(RESULTS_PATH, `${JSON.stringify(out, null, 2)}\n`);
	process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
	console.error(`api-cases.mjs: ${err?.stack ?? err}`);
	process.exitCode = 1;
});
