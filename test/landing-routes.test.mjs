// The public page's routes against the real server (server.mjs), single organization:
// when the page is on or off, what / answers for every kind of visitor, the page's files,
// the form's address, the dashboard's own routes, and the Google verification file.
// Multi-organization cases: landing-routes-multi-org.test.mjs. Run with:
//   node --test test/landing-routes.test.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD, authed, login } from "./helpers.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-landing-routes-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";
delete process.env.TARGET_MULTI_ORG;
delete process.env.TARGET_LANDING;
delete process.env.TARGET_PUBLIC_URL;
delete process.env.RENDER_EXTERNAL_URL;

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
const control = await import("../control-plane.mjs");
const auth = await import("../auth.mjs");
const routes = await import("../landing/server-routes.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const DASHBOARD_TITLE = "<title>Target · Report Dashboard</title>";
const isPage = (r) => r.status === 200 && r.type.startsWith("text/html") && r.text.includes('id="landing-data"');
// The dashboard answers with its bundle, or with the server's own notice when the bundle is not built here.
const DASHBOARD_BUILT = fs.existsSync(path.join(ROOT, "public/dist/index.html"));
const isDashboard = (r) =>
	!isPage(r) && r.type.startsWith("text/html") && (r.text.includes(DASHBOARD_TITLE) || /<title>Dashboard (not built|out of date)<\/title>/.test(r.text));
/** The Google verification file answers its own bytes once the bundle is built (it is copied from ui/public). */
const googleFileAnswers = (r) =>
	DASHBOARD_BUILT
		? r.status === 200 && r.bytes.equals(fs.readFileSync(path.join(ROOT, "ui/public/googledee01a7da108caa3.html")))
		: r.status === 503;
const isJsonError = (r, status) => r.status === status && r.type.startsWith("application/json");

/** A request whose path is sent exactly as written: the URL parser of fetch would resolve the dot segments first. */
function rawGet(rawPath) {
	return new Promise((resolve, reject) => {
		const port = new URL(base).port;
		const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				const bytes = Buffer.concat(chunks);
				resolve({ status: res.statusCode, type: res.headers["content-type"] ?? "", cache: res.headers["cache-control"] ?? "", text: bytes.toString("utf8"), bytes });
			});
		});
		req.on("error", reject);
		req.end();
	});
}

async function get(pathname, { cookie, headers = {}, method = "GET", body } = {}) {
	const init = { method, redirect: "manual", headers: { ...authed(cookie), ...headers } };
	if (body !== undefined) {
		init.body = typeof body === "string" ? body : JSON.stringify(body);
		init.headers["content-type"] = "application/json";
	}
	const res = await fetch(`${base}${pathname}`, init);
	const bytes = Buffer.from(await res.arrayBuffer());
	return {
		status: res.status,
		type: res.headers.get("content-type") ?? "",
		cache: res.headers.get("cache-control") ?? "",
		location: res.headers.get("location"),
		setCookie: res.headers.get("set-cookie") ?? "",
		text: bytes.toString("utf8"),
		bytes,
	};
}

/** Runs `fn` with some environment variables set (undefined = unset), then restores them. */
async function withEnv(vars, fn) {
	const saved = {};
	for (const [key, value] of Object.entries(vars)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const jwtOf = (cookie) => decodeURIComponent(cookie.match(/target_auth=([^;]+)/)[1]);
const payloadOf = (cookie) => JSON.parse(Buffer.from(jwtOf(cookie).split(".")[1], "base64url").toString("utf8"));
/** A cookie signed with the server's real secret, for the given payload. */
const cookieFor = (payload) => `target_auth=${encodeURIComponent(auth.signJwt(payload, db.getJwtSecret()))}`;

let adminCookie;
let memberCookie;
let memberId;
let goneCookie;
let goneId;
let superCookie;
const MEMBER = "member@example.com";
const MEMBER_PASSWORD = "member-password-123";
const GONE = "gone@example.com";
const GONE_PASSWORD = "gone-password-123";
const SUPER = "super@example.com";
const SUPER_PASSWORD = "super-password-12";

async function makeMember(email, password) {
	const hash = await auth.hashPassword(password);
	return db.runWithOrg(db.DEFAULT_ORG_ID, () => {
		const user = db.createAuthUser({ email });
		db.setUserPassword(user.id, hash);
		return user;
	});
}

before(async () => {
	adminCookie = await login(base);
	const member = await makeMember(MEMBER, MEMBER_PASSWORD);
	memberId = member.id;
	memberCookie = (await get("/api/auth/login", { method: "POST", body: { email: MEMBER, password: MEMBER_PASSWORD } })).setCookie.split(";")[0];
	const gone = await makeMember(GONE, GONE_PASSWORD);
	goneId = gone.id;
	goneCookie = (await get("/api/auth/login", { method: "POST", body: { email: GONE, password: GONE_PASSWORD } })).setCookie.split(";")[0];
	const su = control.ensurePendingSuperuser(SUPER);
	control.setSuperuserPassword(su.id, await auth.hashPassword(SUPER_PASSWORD));
	const suLogin = await get("/api/auth/login", { method: "POST", body: { email: SUPER, password: SUPER_PASSWORD } });
	assert.equal(suLogin.status, 200, suLogin.text);
	superCookie = suLogin.setCookie.split(";")[0];
	assert.ok(memberCookie.startsWith("target_auth=") && goneCookie.startsWith("target_auth=") && superCookie.startsWith("target_auth="));
});

test("landingEnabled: TARGET_LANDING wins, otherwise only a public URL on targetworkflows.com turns the page on", () => {
	const on = (env, publicUrl = () => "http://127.0.0.1:8900") => routes.landingEnabled({ env, publicUrl });
	assert.equal(on({ TARGET_LANDING: "1" }), true);
	assert.equal(on({ TARGET_LANDING: "0" }, () => "https://targetworkflows.com"), false);
	assert.equal(on({}, () => "https://targetworkflows.com"), true);
	assert.equal(on({}, () => "https://www.targetworkflows.example"), false);
	assert.equal(on({}), false);
	assert.equal(on({ TARGET_LANDING: "true" }), false, "only 1 and 0 are flags; anything else is the default");
});

test("the page is on with TARGET_LANDING=1, and with a public URL on targetworkflows.com", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isPage(await get("/")), "TARGET_LANDING=1 on a local server");
	});
	await withEnv({ TARGET_LANDING: undefined, TARGET_PUBLIC_URL: "https://targetworkflows.com", RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isPage(await get("/")), "public URL on targetworkflows.com");
	});
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: "https://app.example.com", RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isPage(await get("/")), "TARGET_LANDING=1 wins over another public URL");
	});
});

test("the page is off with TARGET_LANDING=0, and by default on any other host", async () => {
	await withEnv({ TARGET_LANDING: "0", TARGET_PUBLIC_URL: "https://targetworkflows.com", RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isDashboard(await get("/")), "TARGET_LANDING=0 wins over the public URL");
	});
	await withEnv({ TARGET_LANDING: undefined, TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isDashboard(await get("/")), "default on a local server");
	});
	await withEnv({ TARGET_LANDING: undefined, TARGET_PUBLIC_URL: "https://app.example.com", RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isDashboard(await get("/")), "default on another host");
	});
});

test("with the page off, / is the dashboard and the page's files and the form's address are 404", async () => {
	await withEnv({ TARGET_LANDING: "0", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const dashboard = await get("/");
		assert.ok(isDashboard(dashboard));
		assert.equal(dashboard.cache, "no-store", "/ is never cacheable, the page off as well");
		const broken = await get("/", { cookie: "target_auth=broken" });
		assert.ok(isDashboard(broken), "a broken cookie gets the dashboard too");
		assert.equal(broken.cache, "no-store");
		for (const file of ["/landing/assets/page.css", "/landing/assets/page.js", "/landing/assets/img/all-workflows.webp", "/landing/assets/fonts/fonts.css"]) {
			const r = await get(file);
			assert.equal(r.status, 404, `${file} is 404 with the page off`);
		}
		assert.ok(isJsonError(await get("/api/access-requests", { method: "POST", body: { name: "x" } }), 404), "the form's address is 404");
		assert.ok(isJsonError(await get("/api/access-requests", { method: "GET" }), 404), "the form's address is 404 for every method");
	});
});

test("with the page off, the dashboard's routes, health, the API and the Google file answer as on main", async () => {
	await withEnv({ TARGET_LANDING: "0", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		for (const route of ["/login", "/setup", "/reset", "/link/device/abc"]) {
			assert.ok(isDashboard(await get(route)), `${route} is the dashboard`);
		}
		assert.deepEqual(JSON.parse((await get("/health")).text), { ok: true });
		assert.ok(isJsonError(await get("/api/auth/me"), 401));
		assert.ok(googleFileAnswers(await get("/googledee01a7da108caa3.html")), "the Google verification file answers");
	});
});

test("with the page on, / is the page for a visitor without a session, in the language the request asks for", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const plain = await get("/");
		assert.ok(isPage(plain));
		assert.match(plain.text, /<html lang="en">/, "English by default");
		assert.match(plain.text, /<title>Target and target-server<\/title>/);
		assert.equal(plain.cache, "no-store", "the page is never cacheable");
		assert.match((await get("/", { headers: { "accept-language": "es-ES,es;q=0.9" } })).text, /<html lang="es">/);
		assert.match((await get("/?lang=es")).text, /<html lang="es">/);
		assert.match((await get("/", { cookie: "target_lang=es" })).text, /<html lang="es">/, "the choice of an earlier visit");
		assert.match((await get("/?lang=en", { cookie: "target_lang=es" })).text, /<html lang="en">/, "the query wins over the cookie");
	});
});

test("with the page on, / is the dashboard for a valid session and for the superuser", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const admin = await get("/", { cookie: adminCookie });
		assert.ok(isDashboard(admin), "a valid session gets the dashboard");
		assert.equal(admin.cache, "no-store", "the dashboard answer at / is never cacheable either");
		assert.ok(isDashboard(await get("/", { cookie: superCookie })), "the superuser gets the dashboard");
		assert.ok(isDashboard(await get("/", { cookie: memberCookie })), "a normal member gets the dashboard");
	});
});

test("with the page on, an expired, broken, forged or orphaned cookie is no session: the page, never JSON", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const payload = payloadOf(adminCookie);
		const now = Math.floor(Date.now() / 1000);
		const cases = {
			expired: cookieFor({ ...payload, exp: now - 60 }),
			broken: "target_auth=not-a-token",
			"broken base64": "target_auth=a.b.c",
			forged: `target_auth=${encodeURIComponent(jwtOf(adminCookie).slice(0, -4) + "AAAA")}`,
			"orphan user": cookieFor({ ...payload, sub: "00000000-0000-4000-8000-000000000000", iat: now, exp: now + 3600 }),
			"orphan org": cookieFor({ ...payload, org: "org_removed", iat: now, exp: now + 3600 }),
		};
		for (const [label, cookie] of Object.entries(cases)) {
			const r = await get("/", { cookie });
			assert.ok(isPage(r), `${label}: the page`);
			assert.equal(r.cache, "no-store", `${label}: never cacheable`);
		}
	});
});

test("with the page on, a cookie of a user that was removed is no session", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.ok(isDashboard(await get("/", { cookie: goneCookie })), "before the removal the cookie is a session");
		db.runWithOrg(db.DEFAULT_ORG_ID, () => db.deleteAuthUser(goneId));
		assert.ok(isPage(await get("/", { cookie: goneCookie })), "after the removal it is no session");
		assert.ok(isJsonError(await get("/api/auth/me", { cookie: goneCookie }), 401), "the API still answers 401 for it");
	});
});

test("with the page on, a signed-out cookie is no session", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const signedIn = await get("/api/auth/login", { method: "POST", body: { email: MEMBER, password: MEMBER_PASSWORD } });
		const cookie = signedIn.setCookie.split(";")[0];
		assert.ok(isDashboard(await get("/", { cookie })));
		const out = await get("/api/auth/logout", { method: "POST", cookie });
		assert.equal(out.status, 204);
		assert.ok(isPage(await get("/", { cookie })), "the old cookie no longer signs in");
	});
});

test("with the page on, the auth entry queries always get the dashboard, with or without a session", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		for (const query of ["/?auth_error=oauth_failed", "/?auth_error=oauth_denied", "/?choose_org=1"]) {
			for (const cookie of [undefined, adminCookie, "target_auth=broken", goneCookie]) {
				const r = await get(query, { cookie });
				assert.ok(isDashboard(r), `${query} with ${cookie ? "a cookie" : "no cookie"} is the dashboard`);
				assert.equal(r.cache, "no-store", `${query} is never cacheable`);
			}
		}
	});
});

test("with the page on, /login, /setup, /reset and /link/device/x are the dashboard app for every visitor", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const routes = ["/login", "/login?auth_error=oauth_failed", "/login?choose_org=1", "/setup?token=abc", "/reset?token=abc", "/link/device/x"];
		for (const route of routes) {
			for (const cookie of [undefined, adminCookie, "target_auth=broken", goneCookie]) {
				assert.ok(isDashboard(await get(route, { cookie })), `${route} is the dashboard`);
			}
		}
	});
});

test("with the page on, the page's files answer 200 with their content types, and nothing else under the prefix", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const assets = {
			"/landing/assets/img/all-workflows.webp": ["image/webp", "img/all-workflows.webp"],
			"/landing/assets/fonts/bricolage-grotesque-500_800.woff2": ["font/woff2", "fonts/bricolage-grotesque-500_800.woff2"],
			"/landing/assets/fonts/fonts.css": ["text/css", "fonts/fonts.css"],
			"/landing/assets/page.css": ["text/css", "page.css"],
			"/landing/assets/page.js": ["text/javascript", "page.js"],
			"/landing/assets/access-rules.mjs": ["text/javascript", "access-rules.mjs"],
			"/landing/assets/fonts/OFL-ibmplexsans.txt": ["text/plain", "fonts/OFL-ibmplexsans.txt"],
		};
		for (const [url, [type, file]] of Object.entries(assets)) {
			const r = await get(url, { cookie: "target_auth=broken" });
			assert.equal(r.status, 200, `${url} answers 200`);
			assert.ok(r.type.startsWith(type), `${url} is ${r.type}`);
			assert.equal(r.bytes.equals(fs.readFileSync(path.join(ROOT, "landing/assets", file))), true, `${url} is the file`);
			assert.match(r.cache, /^public, max-age=/);
		}
		for (const url of ["/landing/assets/img/missing.webp", "/landing/assets/README.md"]) {
			assert.ok(isJsonError(await get(url), 404), `${url} is not served`);
		}
		// The URL parser resolves "%2e%2e" and "../" before the server sees them, so these two reach the dashboard's
		// route for /server.mjs and /package.json: its answer is 404 with the bundle built, and the build notice (503)
		// without it. Either way they are not served as files of the page, and not as the server's source.
		for (const url of ["/landing/assets/%2e%2e/%2e%2e/server.mjs", "/landing/assets/fonts/../../../package.json"]) {
			const r = await get(url);
			assert.equal(r.status, DASHBOARD_BUILT ? 404 : 503, `${url} is not served (${r.status})`);
			assert.ok(!r.text.includes("createServer") && !r.text.includes('"name": "target-server"'), `${url} is not the server's source`);
		}
		// An encoded separator is not resolved by the URL parser: it reaches the page's files, which refuse it.
		const encoded = await rawGet("/landing/assets/..%2F..%2Fserver.mjs");
		assert.ok(isJsonError(encoded, 404), "an encoded traversal is refused by the page's files");
	});
});

test("with the page on, the dashboard's own files and the Google file answer as before, and the API still checks sessions", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		assert.deepEqual(JSON.parse((await get("/health")).text), { ok: true });
		assert.ok(isJsonError(await get("/api/auth/me"), 401));
		assert.ok(isJsonError(await get("/api/auth/me", { cookie: "target_auth=broken" }), 401));
		assert.ok(isJsonError(await get("/api/auth/me", { cookie: goneCookie }), 401));
		const me = await get("/api/auth/me", { cookie: adminCookie });
		assert.equal(me.status, 200);
		assert.ok(googleFileAnswers(await get("/googledee01a7da108caa3.html", { cookie: "target_auth=broken" })), "the Google verification file answers");
	});
});

test("with the page on, the form's address answers the form's handler, without a session, and only to POST", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const posted = await get("/api/access-requests", { method: "POST", body: { name: "x" }, cookie: "target_auth=broken" });
		assert.ok(isJsonError(posted, 400), "the form's rules answer: the other fields are missing");
		assert.deepEqual(JSON.parse(posted.text), { errors: { business: "required", email: "required", use: "required", language: "required" } });
		assert.ok(isJsonError(await get("/api/access-requests"), 405), "only POST");
	});
});

test("after signing in from /login the address is /, and / then gives the dashboard for that session", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const signedIn = await get("/api/auth/login", { method: "POST", body: { email: DEFAULT_ADMIN_EMAIL, password: DEFAULT_ADMIN_PASSWORD } });
		assert.equal(signedIn.status, 200);
		const cookie = signedIn.setCookie.split(";")[0];
		assert.ok(isDashboard(await get("/", { cookie })), "the dashboard answers / for the new session");
		assert.ok(isDashboard(await get("/login", { cookie })), "/login is the dashboard app for a session too");
	});
});

test("the page's log-in button leads to /login, which is the dashboard's sign-in", async () => {
	await withEnv({ TARGET_LANDING: "1", TARGET_PUBLIC_URL: undefined, RENDER_EXTERNAL_URL: undefined }, async () => {
		const page = await get("/");
		assert.match(page.text, /<a class="login" href="\/login">/);
		assert.ok(isDashboard(await get("/login")));
	});
});
