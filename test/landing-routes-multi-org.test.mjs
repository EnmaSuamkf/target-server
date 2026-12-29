// The public page's routes against the real server with TARGET_MULTI_ORG=1: a visitor's
// session is checked against the organization of the cookie, so a cookie of a removed or
// disabled organization, or of a removed membership, is no session (the page), and the
// dashboard's own routes still answer the app. Single-organization cases:
// landing-routes.test.mjs. Run with: node --test test/landing-routes-multi-org.test.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-landing-multi-org-"));
process.env.TARGET_MULTI_ORG = "1";
process.env.TARGET_DEVICE_LINKING_MODE = "required";
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";
process.env.TARGET_LANDING = "1";
delete process.env.TARGET_PUBLIC_URL;
delete process.env.RENDER_EXTERNAL_URL;

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
const control = await import("../control-plane.mjs");
const auth = await import("../auth.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const DASHBOARD_TITLE = "<title>Target · Report Dashboard</title>";
const isPage = (r) => r.status === 200 && r.type.startsWith("text/html") && r.text.includes('id="landing-data"');
// The dashboard answers with its bundle, or with the server's own notice when the bundle is not built here.
const isDashboard = (r) =>
	!isPage(r) && r.type.startsWith("text/html") && (r.text.includes(DASHBOARD_TITLE) || /<title>Dashboard (not built|out of date)<\/title>/.test(r.text));
const isJsonError = (r, status) => r.status === status && r.type.startsWith("application/json");

async function get(pathname, { cookie, method = "GET", body } = {}) {
	const headers = cookie ? { cookie } : {};
	const init = { method, redirect: "manual", headers };
	if (body !== undefined) {
		init.body = JSON.stringify(body);
		init.headers = { ...headers, "content-type": "application/json" };
	}
	const res = await fetch(`${base}${pathname}`, init);
	const bytes = Buffer.from(await res.arrayBuffer());
	return {
		status: res.status,
		type: res.headers.get("content-type") ?? "",
		cache: res.headers.get("cache-control") ?? "",
		setCookie: res.headers.get("set-cookie") ?? "",
		text: bytes.toString("utf8"),
		bytes,
	};
}

const jwtOf = (cookie) => decodeURIComponent(cookie.match(/target_auth=([^;]+)/)[1]);
const payloadOf = (cookie) => JSON.parse(Buffer.from(jwtOf(cookie).split(".")[1], "base64url").toString("utf8"));
const cookieFor = (payload) => `target_auth=${encodeURIComponent(auth.signJwt(payload, db.getJwtSecret()))}`;

const PASSWORD = "org-password-123";
const ALICE = "alice@org-a.example.com";
const BOB = "bob@org-off.example.com";
const CAROL = "carol@org-gone.example.com";
let aliceCookie;
let bobCookie;
let carolCookie;

async function addUser(orgId, email) {
	const hash = await auth.hashPassword(PASSWORD);
	const user = db.runWithOrg(orgId, () => {
		const created = db.createAuthUser({ email });
		db.setUserPassword(created.id, hash);
		return created;
	});
	return user;
}

async function signIn(email) {
	const res = await get("/api/auth/login", { method: "POST", body: { email, password: PASSWORD } });
	assert.equal(res.status, 200, res.text);
	return res.setCookie.split(";")[0];
}

before(async () => {
	control.createOrganization({ id: "org_a", slug: "alpha", name: "Alpha", dbPath: path.join(tmpDir, "org-a.db") });
	control.createOrganization({ id: "org_off", slug: "off", name: "Off", dbPath: path.join(tmpDir, "org-off.db") });
	control.createOrganization({ id: "org_gone", slug: "gone", name: "Gone", dbPath: path.join(tmpDir, "org-gone.db") });
	for (const id of ["org_a", "org_off", "org_gone"]) db.runWithOrg(id, () => db.open());
	await addUser("org_a", ALICE);
	await addUser("org_off", BOB);
	await addUser("org_gone", CAROL);
	aliceCookie = await signIn(ALICE);
	bobCookie = await signIn(BOB);
	carolCookie = await signIn(CAROL);
	assert.equal(payloadOf(aliceCookie).org, "org_a");
});

test("multi-org: no cookie gets the page; a valid session of an active organization gets the dashboard", async () => {
	assert.ok(isPage(await get("/")));
	const r = await get("/", { cookie: aliceCookie });
	assert.ok(isDashboard(r));
	assert.equal(r.cache, "no-store");
	assert.equal((await get("/api/auth/me", { cookie: aliceCookie })).status, 200, "the API agrees: a session");
});

test("multi-org: a cookie of an organization that was deleted is no session at /, and the API still answers 401", async () => {
	assert.ok(isDashboard(await get("/", { cookie: carolCookie })), "before the deletion it is a session");
	control.deleteOrganizationCascade("org_gone");
	assert.ok(isPage(await get("/", { cookie: carolCookie })), "after the deletion: the page, never JSON");
	assert.ok(isJsonError(await get("/api/auth/me", { cookie: carolCookie }), 401), "the API still answers 401");
	assert.ok(isDashboard(await get("/login", { cookie: carolCookie })), "/login is the dashboard app, not a JSON error");
	assert.ok(isDashboard(await get("/setup?token=x", { cookie: carolCookie })));
});

test("multi-org: a cookie of a disabled organization is no session at /, and /login is the app", async () => {
	assert.ok(isDashboard(await get("/", { cookie: bobCookie })), "before the disable it is a session");
	control.setOrganizationStatus("org_off", "disabled");
	assert.ok(isPage(await get("/", { cookie: bobCookie })), "a disabled organization is no session");
	assert.ok(isJsonError(await get("/api/auth/me", { cookie: bobCookie }), 403), "the API still answers org_disabled");
	assert.ok(isDashboard(await get("/login", { cookie: bobCookie })));
});

test("multi-org: a cookie whose membership was removed is no session at /", async () => {
	assert.ok(isDashboard(await get("/", { cookie: aliceCookie })));
	control.deleteUserDirectoryMembership({ email: ALICE, orgId: "org_a" });
	assert.ok(isPage(await get("/", { cookie: aliceCookie })), "no membership, no session");
	assert.ok(isJsonError(await get("/api/auth/me", { cookie: aliceCookie }), 401));
});

test("multi-org: expired, broken, forged and orphaned cookies are no session, never JSON", async () => {
	const now = Math.floor(Date.now() / 1000);
	const payload = payloadOf(aliceCookie);
	const forged = `target_auth=${encodeURIComponent(jwtOf(aliceCookie).slice(0, -4) + "AAAA")}`;
	const cases = {
		expired: cookieFor({ ...payload, exp: now - 60 }),
		broken: "target_auth=not-a-token",
		forged,
		"orphan user": cookieFor({ ...payload, sub: "00000000-0000-4000-8000-000000000000", iat: now, exp: now + 3600 }),
		"orphan org": cookieFor({ ...payload, org: "org_removed", iat: now, exp: now + 3600 }),
	};
	for (const [label, cookie] of Object.entries(cases)) {
		const r = await get("/", { cookie });
		assert.ok(isPage(r), `${label}: the page`);
		assert.equal(r.cache, "no-store", `${label}: never cacheable`);
	}
});

test("multi-org: the auth entry queries are the dashboard, with or without a session", async () => {
	for (const query of ["/?auth_error=oauth_failed", "/?auth_error=oauth_denied", "/?choose_org=1", "/login?choose_org=1", "/login?auth_error=not_invited"]) {
		for (const cookie of [undefined, aliceCookie, carolCookie, "target_auth=broken"]) {
			assert.ok(isDashboard(await get(query, { cookie })), `${query} is the dashboard`);
		}
	}
});

test("multi-org: the dashboard's routes never answer a JSON error for a stale cookie", async () => {
	for (const route of ["/login", "/setup?token=abc", "/reset?token=abc", "/link/device/x"]) {
		for (const cookie of [aliceCookie, carolCookie, bobCookie, "target_auth=broken"]) {
			assert.ok(isDashboard(await get(route, { cookie })), `${route} is the dashboard`);
		}
	}
});

test("multi-org: the page's files answer without a session and without an organization", async () => {
	const r = await get("/landing/assets/img/all-workflows.webp", { cookie: carolCookie });
	assert.equal(r.status, 200);
	assert.ok(r.type.startsWith("image/webp"));
	assert.equal((await get("/landing/assets/fonts/bricolage-grotesque-500_800.woff2", { cookie: "target_auth=broken" })).type.startsWith("font/woff2"), true);
	assert.ok([200, 503].includes((await get("/googledee01a7da108caa3.html", { cookie: carolCookie })).status), "the Google file is served or its build notice is");
	assert.equal(fs.readFileSync(path.join(ROOT, "landing/assets/page.css")).length > 0, true);
});

test("multi-org: the form's address answers without resolving an organization, so no cookie changes it", async () => {
	const posted = await get("/api/access-requests", { method: "POST", body: { name: "x" }, cookie: carolCookie });
	assert.ok(isJsonError(posted, 400), "the form's rules answer, not a 401 from the organization check");
	assert.equal(JSON.parse(posted.text).errors.name, undefined, "the name was sent and is right");
});

test("multi-org: signing in from /login gives a session that / answers with the dashboard", async () => {
	const DANA = "dana@org-a.example.com";
	await addUser("org_a", DANA);
	const cookie = await signIn(DANA);
	assert.equal(payloadOf(cookie).org, "org_a");
	assert.ok(isDashboard(await get("/", { cookie })));
	assert.ok(isDashboard(await get("/login", { cookie })));
});

test("multi-org: the page off, / with a stale cookie is the dashboard, not a JSON error", async () => {
	const saved = process.env.TARGET_LANDING;
	process.env.TARGET_LANDING = "0";
	try {
		const stale = await get("/", { cookie: carolCookie });
		assert.ok(isDashboard(stale), "off: the dashboard");
		assert.equal(stale.cache, "no-store", "off: / is never cacheable");
		assert.ok(isJsonError(await get("/landing/assets/page.css"), 404), "off: the page's files are 404");
		assert.ok(isJsonError(await get("/api/access-requests", { method: "POST", body: {}, cookie: aliceCookie }), 404), "off: the form's address is 404");
		assert.ok(isDashboard(await get("/?auth_error=oauth_failed")));
	} finally {
		if (saved === undefined) delete process.env.TARGET_LANDING;
		else process.env.TARGET_LANDING = saved;
	}
});
