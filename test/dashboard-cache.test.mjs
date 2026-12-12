/**
 * The dashboard's GET activity endpoints are served through a response cache
 * (dashboard-cache.mjs). These tests pin its contract: hits and misses, the
 * invalidation rules (ingest and every non-GET request), the TTL, the ETag/304
 * path, scope isolation, single-flight and the LRU bounds. The unit tests drive
 * the cache with an injected clock; the HTTP tests drive a real server.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { once } from "node:events";
import { createActivityCache, etagMatches, normalizeQuery, ACTIVITY_CACHE_TTL_MS } from "../dashboard-cache.mjs";
import { login } from "./helpers.mjs";
import { hashPassword } from "../auth.mjs";

const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "password-target-server";
const OWN_PASSWORD = "cache-password-12";

// --- unit: the cache alone -------------------------------------------------

function clock(start = 1_000_000) {
	let t = start;
	return { now: () => t, advance: (ms) => (t += ms) };
}

const countingRun = (payload = (n) => ({ n })) => {
	const state = { calls: 0 };
	state.run = async () => {
		state.calls += 1;
		return { status: 200, payload: payload(state.calls) };
	};
	return state;
};

const ALL = { orgId: "org-a", scope: "all", path: "/api/stats", query: "" };

test("normalizeQuery sorts parameters so equal queries share one key", () => {
	assert.equal(normalizeQuery(new URLSearchParams("b=2&a=1&a=0")), "a=0&a=1&b=2");
	assert.equal(normalizeQuery(new URLSearchParams("")), "");
});

test("a second identical request is a hit and does not compute again", async () => {
	const cache = createActivityCache();
	const state = countingRun();
	const first = await cache.serve({ ...ALL, run: state.run });
	const second = await cache.serve({ ...ALL, run: state.run });
	assert.equal(first.source, "miss");
	assert.equal(second.source, "hit");
	assert.equal(state.calls, 1);
	assert.equal(second.body, first.body);
	assert.equal(second.etag, first.etag);
	assert.match(first.etag, /^W\/"/);
});

test("a data-version bump for the org invalidates its entries, and only its entries", async () => {
	const cache = createActivityCache();
	const state = countingRun();
	const other = countingRun();
	await cache.serve({ ...ALL, run: state.run });
	await cache.serve({ ...ALL, orgId: "org-b", run: other.run });
	cache.bumpDataVersion("org-a");
	const after = await cache.serve({ ...ALL, run: state.run });
	assert.equal(after.source, "miss");
	assert.equal(state.calls, 2);
	assert.equal((await cache.serve({ ...ALL, orgId: "org-b", run: other.run })).source, "hit");
	assert.equal(other.calls, 1);
});

test("entries expire after the TTL (at most 60 s)", async () => {
	assert.ok(ACTIVITY_CACHE_TTL_MS <= 60_000);
	const c = clock();
	const cache = createActivityCache({ now: c.now });
	const state = countingRun();
	await cache.serve({ ...ALL, run: state.run });
	c.advance(ACTIVITY_CACHE_TTL_MS - 1);
	assert.equal((await cache.serve({ ...ALL, run: state.run })).source, "hit");
	c.advance(1);
	const expired = await cache.serve({ ...ALL, run: state.run });
	assert.equal(expired.source, "miss");
	assert.equal(state.calls, 2);
});

test("a matching If-None-Match on a held entry is a 304 that runs no computation", async () => {
	const cache = createActivityCache();
	const state = countingRun();
	const first = await cache.serve({ ...ALL, run: state.run });
	const revalidated = await cache.serve({ ...ALL, ifNoneMatch: first.etag, run: state.run });
	assert.equal(revalidated.status, 304);
	assert.equal(revalidated.body, null);
	assert.equal(state.calls, 1);
	const stale = await cache.serve({ ...ALL, ifNoneMatch: 'W/"someone-else"', run: state.run });
	assert.equal(stale.status, 200);
	assert.equal(stale.body, first.body);
	cache.bumpDataVersion("org-a");
	const afterWrite = await cache.serve({ ...ALL, ifNoneMatch: first.etag, run: state.run });
	assert.equal(afterWrite.status, 200, "an old ETag must not hide data written since");
	assert.notEqual(afterWrite.etag, first.etag);
	assert.equal(state.calls, 2);
});

test("etagMatches compares weakly and accepts lists and *", () => {
	assert.equal(etagMatches('W/"abc"', 'W/"abc"'), true);
	assert.equal(etagMatches('"abc"', 'W/"abc"'), true);
	assert.equal(etagMatches('W/"x", W/"abc"', 'W/"abc"'), true);
	assert.equal(etagMatches("*", 'W/"abc"'), true);
	assert.equal(etagMatches('W/"abd"', 'W/"abc"'), false);
	assert.equal(etagMatches(null, 'W/"abc"'), false);
});

test("scopes never share an entry", async () => {
	const cache = createActivityCache();
	const all = countingRun((n) => ({ scope: "all", n }));
	const own = countingRun((n) => ({ scope: "own", n }));
	const a = await cache.serve({ ...ALL, run: all.run });
	const b = await cache.serve({ ...ALL, scope: "own:user-1", run: own.run });
	assert.equal(b.source, "miss", "the owner's request must not be served the all-scope body");
	assert.notEqual(b.body, a.body);
	assert.notEqual(b.etag, a.etag);
	assert.equal(own.calls, 1);
	assert.equal((await cache.serve({ ...ALL, run: all.run })).source, "hit");
});

test("error responses and failed computations are never stored", async () => {
	const cache = createActivityCache();
	let calls = 0;
	const notFound = async () => {
		calls += 1;
		return { status: 404, payload: { error: "unknown_workflow" } };
	};
	const first = await cache.serve({ ...ALL, run: notFound });
	const second = await cache.serve({ ...ALL, run: notFound });
	assert.equal(first.status, 404);
	assert.equal(second.source, "miss");
	assert.equal(calls, 2);
	let throwing = 0;
	const boom = async () => {
		throwing += 1;
		throw new Error("db down");
	};
	await assert.rejects(cache.serve({ ...ALL, run: boom }), /db down/);
	await assert.rejects(cache.serve({ ...ALL, run: boom }), /db down/);
	assert.equal(throwing, 2);
});

test("single-flight: 20 concurrent identical misses run one computation", async () => {
	const cache = createActivityCache();
	const state = { calls: 0 };
	const slowRun = async () => {
		state.calls += 1;
		await new Promise((resolve) => setTimeout(resolve, 20));
		return { status: 200, payload: { totalEvents: 42 } };
	};
	const results = await Promise.all(Array.from({ length: 20 }, () => cache.serve({ ...ALL, run: slowRun })));
	assert.equal(state.calls, 1);
	assert.equal(results.filter((r) => r.source === "miss").length, 1);
	assert.equal(results.filter((r) => r.source === "coalesced").length, 19);
	assert.ok(results.every((r) => r.status === 200 && r.body === results[0].body));
});

test("LRU eviction keeps at most maxEntries, dropping the least recently used", async () => {
	const cache = createActivityCache({ maxEntries: 2 });
	const key = (p) => ({ ...ALL, path: `/api/${p}` });
	await cache.serve({ ...key("a"), run: countingRun().run });
	await cache.serve({ ...key("b"), run: countingRun().run });
	assert.equal((await cache.serve({ ...key("a"), run: countingRun().run })).source, "hit");
	await cache.serve({ ...key("c"), run: countingRun().run });
	assert.equal(cache.stats().entries, 2);
	assert.equal((await cache.serve({ ...key("a"), run: countingRun().run })).source, "hit", "a was used recently");
	assert.equal((await cache.serve({ ...key("b"), run: countingRun().run })).source, "miss", "b was the least recently used");
});

test("the byte bound evicts by size and refuses an entry larger than the bound", async () => {
	const cache = createActivityCache({ maxBytes: 100 });
	const big = (p) => ({ status: 200, payload: { s: "x".repeat(50) } });
	await cache.serve({ ...ALL, path: "/api/one", run: async () => big() });
	await cache.serve({ ...ALL, path: "/api/two", run: async () => big() });
	assert.ok(cache.stats().bytes <= 100);
	assert.equal(cache.stats().entries, 1);
	const huge = createActivityCache({ maxBytes: 100 });
	const first = await huge.serve({ ...ALL, run: async () => ({ status: 200, payload: { s: "y".repeat(300) } }) });
	assert.equal(first.status, 200);
	assert.equal(huge.stats().entries, 0);
	assert.equal((await huge.serve({ ...ALL, run: async () => ({ status: 200, payload: { s: "y".repeat(300) } }) })).source, "miss");
});

// --- HTTP: the real server ----------------------------------------------------

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "target-dashboard-cache-")), "t.db");
process.env.TARGET_SERVER_DB = tmpDb;
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
let adminCookie = "";
let ownCookie = "";

after(() => server.close());

const INGEST_BATCH = (batchId, events) => ({
	batch_id: batchId,
	instance_id: "inst-cache",
	version: "0.2.0",
	sent_at: "2026-06-01T12:00:00.000Z",
	user: { display_name: "Ada" },
	events,
});

const ingest = (batchId, events) =>
	fetch(`${base}/ingest`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(INGEST_BATCH(batchId, events)),
	});

const get = (pathname, { cookie = adminCookie, ifNoneMatch } = {}) =>
	fetch(`${base}${pathname}`, {
		headers: { ...(cookie ? { cookie } : {}), ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}) },
	});

async function userWithRole(email, permissions) {
	const role = db.createRole({ name: `role-${email}`, permissions });
	const user = db.createAuthUser({ email, roleId: role.id });
	db.setUserPassword(user.id, await hashPassword(OWN_PASSWORD));
	return user;
}

before(async () => {
	adminCookie = await login(base);
	await userWithRole("cache-own@example.com", ["activity.read.own"]);
	ownCookie = await login(base, { email: "cache-own@example.com", password: OWN_PASSWORD });
	const res = await ingest("cache-seed", [
		{ id: "cache-ev-1", kind: "workflow.created", workflow_id: "wf-cache-1", created_at: "2026-06-01T12:00:00.000Z", data: { name: "Cache one", agent: "claude-code" } },
		{ id: "cache-ev-2", kind: "step.added", workflow_id: "wf-cache-1", created_at: "2026-06-01T12:00:01.000Z", data: { step_id: "s1", order_index: 0 } },
	]);
	assert.equal(res.status, 200);
});

test("the first GET is a miss, the next one a hit; both carry an ETag and private, no-cache", async () => {
	const first = await get("/api/stats");
	assert.equal(first.status, 200);
	assert.equal(first.headers.get("x-target-cache"), "miss");
	assert.equal(first.headers.get("cache-control"), "private, no-cache");
	const etag = first.headers.get("etag");
	assert.match(etag, /^W\//);
	const body = await first.text();
	const second = await get("/api/stats");
	assert.equal(second.headers.get("x-target-cache"), "hit");
	assert.equal(second.headers.get("etag"), etag);
	assert.equal(await second.text(), body);
});

test("If-None-Match with the current ETag gets 304 and an empty body", async () => {
	const first = await get("/api/workflows?limit=25&offset=0");
	const etag = first.headers.get("etag");
	await first.text();
	const revalidated = await get("/api/workflows?limit=25&offset=0", { ifNoneMatch: etag });
	assert.equal(revalidated.status, 304);
	assert.equal(revalidated.headers.get("x-target-cache"), "hit");
	assert.equal(await revalidated.text(), "");
});

test("an ingest invalidates the cache: the next GET is a miss with a new ETag and the new data", async () => {
	const before = await get("/api/stats");
	const beforeEtag = before.headers.get("etag");
	const beforeBody = JSON.parse(await before.text());
	const res = await ingest("cache-second", [
		{ id: "cache-ev-3", kind: "workflow.created", workflow_id: "wf-cache-2", created_at: "2026-06-01T12:05:00.000Z", data: { name: "Cache two" } },
	]);
	assert.equal(res.status, 200);
	const after = await get("/api/stats", { ifNoneMatch: beforeEtag });
	assert.equal(after.status, 200, "an ETag from before the ingest must not give 304");
	assert.equal(after.headers.get("x-target-cache"), "miss");
	assert.notEqual(after.headers.get("etag"), beforeEtag);
	const afterBody = JSON.parse(await after.text());
	assert.equal(afterBody.totalEvents, beforeBody.totalEvents + 1);
});

test("a non-GET request invalidates the cache, even one that does not change the data", async () => {
	await (await get("/api/workflows")).text();
	assert.equal((await get("/api/workflows")).headers.get("x-target-cache"), "hit");
	const res = await fetch(`${base}/api/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
	});
	assert.equal(res.status, 200);
	await res.text();
	assert.equal((await get("/api/workflows")).headers.get("x-target-cache"), "miss");
});

test("errors are not cached: an unknown workflow is a 404 with no-store, and is computed again", async () => {
	const first = await get("/api/workflows/wf-does-not-exist");
	assert.equal(first.status, 404);
	assert.equal(first.headers.get("cache-control"), "no-store");
	await first.text();
	const second = await get("/api/workflows/wf-does-not-exist");
	assert.equal(second.status, 404);
	assert.equal(second.headers.get("x-target-cache"), "miss");
	await second.text();
});

test("an unauthenticated request is refused before the cache and leaves no cache header", async () => {
	const res = await get("/api/stats", { cookie: "" });
	assert.equal(res.status, 401);
	assert.equal(res.headers.get("x-target-cache"), null);
	await res.text();
});

test("scopes are isolated: an own-scope account never gets the all-scope body", async () => {
	const admin = await get("/api/stats");
	assert.equal(admin.status, 200);
	const adminBody = await admin.text();
	const own = await get("/api/stats", { cookie: ownCookie });
	assert.equal(own.status, 200);
	assert.equal(own.headers.get("x-target-cache"), "miss");
	assert.notEqual(own.headers.get("etag"), admin.headers.get("etag"));
	const ownBody = JSON.parse(await own.text());
	assert.equal(ownBody.totalEvents, 0, "the own-scope account owns no events");
	assert.notEqual(JSON.parse(adminBody).totalEvents, 0);
	const adminAgain = await get("/api/stats");
	assert.equal(adminAgain.headers.get("x-target-cache"), "hit");
	assert.equal(await adminAgain.text(), adminBody);
});

test("20 concurrent identical requests after a write produce one computation", async () => {
	const res = await ingest("cache-burst", [
		{ id: "cache-ev-burst", kind: "workflow.created", workflow_id: "wf-cache-burst", created_at: "2026-06-01T12:09:00.000Z", data: { name: "Burst" } },
	]);
	assert.equal(res.status, 200);
	const responses = await Promise.all(Array.from({ length: 20 }, () => get("/api/workflows/names")));
	const sources = responses.map((r) => r.headers.get("x-target-cache"));
	const bodies = await Promise.all(responses.map((r) => r.text()));
	assert.equal(sources.filter((s) => s === "miss").length, 1, `sources: ${sources.join(",")}`);
	assert.ok(sources.every((s) => s === "miss" || s === "hit" || s === "coalesced"));
	assert.ok(bodies.every((b) => b === bodies[0]));
});

test("a write made straight to the database, with no HTTP request, also invalidates", async () => {
	await (await get("/api/instances")).text();
	assert.equal((await get("/api/instances")).headers.get("x-target-cache"), "hit");
	db.upsertInstance({ instance_id: "inst-direct", version: "0.2.0", user: { display_name: "Direct" } }, "2026-06-01T12:10:00.000Z", null);
	const after = await get("/api/instances");
	assert.equal(after.headers.get("x-target-cache"), "miss");
	assert.ok(JSON.parse(await after.text()).instances.some((i) => i.instanceId === "inst-direct"));
});

test("a PRAGMA moves no data version; a write does", async () => {
	const { dataVersion } = await import("../data-version.mjs");
	const handle = db.open();
	const before = dataVersion(db.DEFAULT_ORG_ID);
	handle.exec("PRAGMA wal_checkpoint(PASSIVE);");
	assert.equal(dataVersion(db.DEFAULT_ORG_ID), before, "a checkpoint must not invalidate the cache");
	handle.prepare("UPDATE instances SET events_count = events_count WHERE 0").run();
	assert.equal(dataVersion(db.DEFAULT_ORG_ID), before + 1);
});
