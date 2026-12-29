#!/usr/bin/env node
/**
 * Public page, workflow 3/3 (target-server): the API QA cases C1 to C6 of the program "Public page". They run against
 * the throwaway server only: the page, the sign-in routes, the access form's answers, its mails and its limits.
 * The browser cases C7 to C11 are not in this script.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 QA_ADMIN_PASSWORD=… node QA/public-page/api-cases.mjs
 *
 * The throwaway server is started with: TARGET_LANDING=1, CONTACT_TO_EMAIL=qa-inbox@example.com, the file mail
 * transport (its mails go to .mail-outbox in the repository), a database under /tmp, and the QA administrator
 * admin@admin.com with the password in QA_ADMIN_PASSWORD. Its dashboard is built (npm run build).
 *
 * Environment. Both are required; a run without them refuses with exit 2, before any request:
 *   QA_BASE_URL       the throwaway server: http://127.0.0.1:<port> or http://localhost:<port>
 *   QA_ADMIN_PASSWORD the QA administrator's password. It is read from the environment and never printed or written.
 *
 * Safety. It refuses (exit 2) any other host, any https, any port that is missing, and the ports 8893 and 8890 (the
 * live hub and broker). Each run uses new visitor addresses (198.51.100.0/24 and 198.51.x.x, drawn at random), so
 * the limits of earlier runs do not reach it. It deletes only the mails that its own run wrote to the outbox: the ones
 * whose subject carries the run's marker. Each run sends six mails to qa-inbox@example.com (C3: 2, C6: 4), and the
 * server allows 20 a UTC day, so a few runs a day are the most the throwaway server can take.
 *
 * Output: one line per case, `PASS C<n> <title>` or `FAIL C<n> <title>: <reason>`, a cleanup line, then
 * `QA SUMMARY planned=6 passed=<n> failed=<m>`. The details, every secret masked, go to api-results.json next to this
 * file. Exit code: 0 only when failed=0 and the cleanup left no mail of the run; 1 otherwise; 2 when it refuses to run.
 *
 * Plain Node >= 24, built-ins only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SCRIPT_DIR, "..", "..");
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");
const OUTBOX = path.join(REPO_DIR, ".mail-outbox");
const UI_PUBLIC = path.join(REPO_DIR, "ui", "public");

const LIVE_PORTS = new Set(["8893", "8890"]);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const INBOX = "qa-inbox@example.com";
const ADMIN_EMAIL = "admin@admin.com";
const DASHBOARD_TITLE = "<title>Target · Report Dashboard</title>";
const HEADLINE_ES = "Tu próxima funcionalidad es un <em>workflow</em>, no un prompt.";
const HEADLINE_EN = "Your next feature is a <em>workflow</em>, not a prompt.";
const MAX_ASSET_BYTES = 200 * 1024;
const PLANNED = 6;

const CONTENT_TYPES = {
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".webp": "image/webp",
	".woff2": "font/woff2",
	".txt": "text/plain",
};

// --- Guards: the throwaway server, or nothing ---------------------------------------------

function refuse(message) {
	process.stderr.write(`api-cases.mjs: refusing to run: ${message}\n`);
	process.exit(2);
}

if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);

const BASE_RAW = (process.env.QA_BASE_URL ?? "").trim();
if (BASE_RAW === "") refuse("QA_BASE_URL is not set: the throwaway server's address is required");
const BASE_URL = (() => {
	let url;
	try {
		url = new URL(BASE_RAW);
	} catch {
		refuse(`QA_BASE_URL is not a URL (got ${BASE_RAW})`);
	}
	if (url.protocol !== "http:") refuse(`QA_BASE_URL must be http on a loopback address (got ${url.protocol})`);
	if (!LOCAL_HOSTS.has(url.hostname)) refuse(`QA_BASE_URL must be 127.0.0.1 or localhost (got ${url.hostname}): production is never used`);
	if (url.port === "") refuse("QA_BASE_URL must name its port (for example http://127.0.0.1:8990)");
	if (LIVE_PORTS.has(url.port)) refuse(`QA_BASE_URL uses port ${url.port}, the live hub or broker: never used by QA`);
	return url;
})();

const ADMIN_PASSWORD = (process.env.QA_ADMIN_PASSWORD ?? "").trim();
if (ADMIN_PASSWORD === "") refuse("QA_ADMIN_PASSWORD is not set: the QA administrator's password is required");

// --- Run -----------------------------------------------------------------------------------

const RUN_ID = crypto.randomBytes(4).toString("hex");
const MARKER = `QA-${RUN_ID}`;
const say = (line) => process.stdout.write(`${mask(line)}\n`);

/** A visitor address of the documentation range, new for this run. */
const usedAddresses = new Set();
function newVisitor() {
	for (;;) {
		const address = `198.51.${crypto.randomInt(0, 256)}.${crypto.randomInt(1, 255)}`;
		if (!usedAddresses.has(address)) {
			usedAddresses.add(address);
			return address;
		}
	}
}

// Every secret of the run, masked in the output and in the results file.
const secrets = new Set([ADMIN_PASSWORD]);
function mask(text) {
	let out = String(text);
	for (const value of secrets) out = out.split(value).join("***");
	return out.replace(/target_auth=[^;\s"]+/g, "target_auth=***");
}

const results = {
	runId: RUN_ID,
	startedAt: new Date().toISOString(),
	finishedAt: null,
	server: `${BASE_URL.hostname}:${BASE_URL.port}`,
	cases: [],
	cleanup: null,
	summary: null,
};

function writeResults() {
	const safe = mask(JSON.stringify(results, null, 2));
	try {
		fs.writeFileSync(RESULTS_FILE, `${safe}\n`);
	} catch (err) {
		process.stderr.write(`could not write ${RESULTS_FILE}: ${String(err)}\n`);
	}
}

class CaseFailure extends Error {}
function expect(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

/** One HTTP request to the throwaway server. `body` is sent as JSON, or as it is when `raw` is set. */
function call(method, route, { headers = {}, body, raw = false } = {}) {
	return new Promise((resolve, reject) => {
		const url = new URL(route, BASE_URL);
		const payload = body === undefined ? null : raw ? String(body) : JSON.stringify(body);
		const head = { ...headers };
		if (payload !== null) {
			head["content-type"] = head["content-type"] ?? "application/json";
			head["content-length"] = Buffer.byteLength(payload);
		}
		const req = http.request(
			{
				host: url.hostname.replace(/^\[|\]$/g, ""),
				port: url.port,
				path: `${url.pathname}${url.search}`,
				method,
				headers: head,
				timeout: 10000,
			},
			(res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					const bytes = Buffer.concat(chunks);
					const text = bytes.toString("utf8");
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						// not JSON
					}
					resolve({ status: res.statusCode, headers: res.headers, bytes, text, json });
				});
			},
		);
		req.on("timeout", () => req.destroy(new Error("the server did not answer in 10 seconds")));
		req.on("error", reject);
		if (payload !== null) req.write(payload);
		req.end();
	});
}

const cookieOf = (response) => {
	const raw = response.headers["set-cookie"];
	const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
	const found = list.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	return found ?? null;
};

/** The e-mails of the outbox, now, whose text satisfies `keep`. */
function mailsWhere(keep) {
	if (!fs.existsSync(OUTBOX)) return [];
	return fs
		.readdirSync(OUTBOX)
		.filter((file) => file.endsWith(".eml"))
		.map((file) => ({ file, text: fs.readFileSync(path.join(OUTBOX, file), "utf8") }))
		.filter(({ text }) => keep(text));
}

/** The mails of the run: the ones that carry its marker. */
const mailsWith = (marker) => mailsWhere((text) => text.includes(marker));

/** The mails of one request, by its company line: exact, so that one company never matches another. */
const mailsFor = (business) => mailsWhere((text) => text.includes(`\nCompany or team: ${business}\n`));

/** A valid request of the access form, with a company that names it, so that its mail can be found. */
function validRequest(tag, extra = {}) {
	return {
		name: `QA-${tag}`,
		business: `${MARKER}-${tag}`,
		email: `qa-${tag.toLowerCase()}-${RUN_ID}@example.com`,
		phone: "+34 600 123 456",
		use: `QA-${tag} wants a backoffice with agents.`,
		language: "es",
		website: "",
		...extra,
	};
}

// --- The cases -----------------------------------------------------------------------------

const CASES = [
	["C1", "Page for visitors"],
	["C2", "Root and sign-in"],
	["C3", "A valid request"],
	["C4", "Wrong requests"],
	["C5", "Robots and other sites"],
	["C6", "Limit per visitor"],
];

/** C1: the page for a visitor without a session, in both languages, with every file it names. */
async function c1() {
	const es = await call("GET", "/?lang=es");
	expect(es.status === 200, `GET /?lang=es answered ${es.status}, not 200`);
	expect(String(es.headers["content-type"] ?? "").startsWith("text/html"), `the page is ${es.headers["content-type"]}, not text/html`);
	expect(String(es.headers["cache-control"] ?? "").includes("no-store"), "the page is cacheable: no Cache-Control no-store");
	expect(es.text.includes(HEADLINE_ES), "the Spanish headline is not on the Spanish page");
	const en = await call("GET", "/?lang=en");
	expect(en.status === 200 && en.text.includes(HEADLINE_EN), "the English headline is not on the English page");
	expect(!en.text.includes(HEADLINE_ES), "the English page carries the Spanish headline");

	const named = new Set();
	for (const match of es.text.matchAll(/<(link|script|img)\b[^>]*?\s(?:href|src)="([^"]+)"/g)) {
		const value = match[2];
		// The canonical and alternate links name the address of the site, and the icon is inline data: they load nothing.
		if (value.startsWith("data:") || /\srel="(canonical|alternate|icon)"/.test(match[0])) continue;
		expect(value.startsWith("/") && !value.startsWith("//"), `the page loads ${value} from another host`);
		named.add(value);
	}
	expect(named.size > 0, "the page names no file");
	const images = [...es.text.matchAll(/<img [^>]*src="(\/landing\/assets\/img\/[^"]+)"/g)].map((m) => m[1]);
	expect(new Set(images).size === 23, `the page names ${new Set(images).size} screenshots, not 23`);

	const fetched = [];
	const files = new Set([...named, ...images]);
	const cssText = [];
	for (const file of files) {
		if (!file.startsWith("/landing/assets/")) continue;
		const r = await call("GET", file);
		const ext = path.extname(file.split("?")[0]);
		expect(r.status === 200, `${file} answered ${r.status}`);
		expect(String(r.headers["content-type"] ?? "").startsWith(CONTENT_TYPES[ext]), `${file} is ${r.headers["content-type"]}, not ${CONTENT_TYPES[ext]}`);
		expect(r.bytes.length <= MAX_ASSET_BYTES, `${file} is ${r.bytes.length} bytes, over 200 KB`);
		if (ext === ".css") cssText.push(r.text);
		fetched.push(file);
	}
	for (const css of cssText) {
		expect(!/@import/.test(css), "a stylesheet imports another file: nothing may be loaded that way");
		for (const [, target] of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
			expect(!/^(https?:)?\/\//.test(target) && !/^[a-z]+:/i.test(target), `a stylesheet loads ${target} from another host`);
		}
	}
	const fonts = [...cssText.join("\n").matchAll(/url\((?:'|")?([^'")]+\.woff2)/g)].map((m) => `/landing/assets/fonts/${m[1]}`);
	for (const font of new Set(fonts)) {
		const r = await call("GET", font);
		expect(r.status === 200 && String(r.headers["content-type"]).startsWith("font/woff2"), `${font} is not a WOFF2 file of 200`);
		fetched.push(font);
	}
	// Five files: the three weights of IBM Plex Mono and Bricolage Grotesque, and IBM Plex Sans (its 500 and 600 use the 400 file).
	expect(new Set(fonts).size === 5, `the stylesheet names ${new Set(fonts).size} font files, not 5`);
	const script = await call("GET", "/landing/assets/page.js");
	expect(script.status === 200, `the browser script answered ${script.status}`);
	expect(!/https?:\/\//.test(script.text), "the browser script names another host");
	// The modules the browser script imports are files the page names too: each one answers 200 as a script.
	const imports = [...script.text.matchAll(/^import\s[^'"]*from\s+'(\.[^']+)'/gm)].map((m) => m[1]);
	expect(imports.length > 0, "the browser script imports no local module");
	for (const spec of imports) {
		const file = `/landing/assets/${spec.replace(/^\.\//, "")}`;
		const r = await call("GET", file);
		expect(r.status === 200 && String(r.headers["content-type"]).startsWith("text/javascript"), `${file}, imported by the browser script, is not a script of 200`);
		expect(r.bytes.length <= MAX_ASSET_BYTES, `${file} is over 200 KB`);
		fetched.push(file);
	}
	return `${fetched.length} local files answered with their content types; both languages; no-store`;
}

/** C2: the dashboard and the page as the routes say. */
async function c2() {
	const login = await call("POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	expect(login.status === 200, `the QA administrator could not sign in (${login.status})`);
	const session = cookieOf(login);
	expect(session !== null, "the sign-in gave no session cookie");

	const withSession = await call("GET", "/", { headers: { cookie: session } });
	expect(withSession.text.includes(DASHBOARD_TITLE), "with a session, / is not the dashboard");
	expect(String(withSession.headers["cache-control"] ?? "").includes("no-store"), "the dashboard at / is cacheable");

	const broken = await call("GET", "/", { headers: { cookie: "target_auth=not-a-session" } });
	expect(broken.text.includes('id="landing-data"'), "with a broken cookie, / is not the page");
	const malformed = await call("GET", "/", { headers: { cookie: "target_auth=a.b.c" } });
	expect(malformed.text.includes('id="landing-data"'), "with a malformed cookie, / is not the page");

	for (const route of ["/?auth_error=oauth_failed", "/?choose_org=1", "/login", "/setup?token=x", "/reset?token=x", "/link/device/x"]) {
		const r = await call("GET", route);
		expect(r.status === 200 && r.text.includes(DASHBOARD_TITLE), `${route} is not the dashboard app`);
	}

	const health = await call("GET", "/health");
	expect(health.status === 200 && health.json?.ok === true, "/health does not answer { ok: true }");
	const me = await call("GET", "/api/auth/me");
	expect(me.status === 401, `/api/auth/me without a session answered ${me.status}, not 401`);
	const google = fs.readdirSync(UI_PUBLIC).find((name) => /^google[\w]*\.html$/.test(name));
	expect(google !== undefined, "the repository has no Google verification file");
	const verification = await call("GET", `/${google}`);
	expect(verification.status === 200, `the Google verification file answered ${verification.status}`);
	// Last, because a sign-out ends every session of the administrator: a second sign-in is signed out at /.
	const second = await call("POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	const signedIn = cookieOf(second);
	expect(signedIn !== null, "the second sign-in gave no session");
	const before = await call("GET", "/", { headers: { cookie: signedIn } });
	expect(before.text.includes(DASHBOARD_TITLE), "the second session is not the dashboard before the sign-out");
	const out = await call("POST", "/api/auth/logout", { headers: { cookie: signedIn } });
	expect(out.status === 204, `the sign-out answered ${out.status}, not 204`);
	const after = await call("GET", "/", { headers: { cookie: signedIn } });
	expect(after.text.includes('id="landing-data"'), "after the sign-out, / with the old cookie is not the page");
	return "dashboard with a session, page with no, broken or signed-out cookies, auth entries and sign-in routes as stated; /health, the API and the Google file as before";
}

/** C3: a valid request sends exactly one mail, with the visitor's address as Reply-To, for two visitors. */
async function c3() {
	const visitorEs = newVisitor();
	const es = validRequest("ES");
	const beforeEs = mailsFor(es.business).length;
	const sent = await call("POST", "/api/access-requests", { body: es, headers: { "cf-connecting-ip": visitorEs } });
	expect(sent.status === 200 && sent.json?.ok === true, `the Spanish request answered ${sent.status}`);
	const esMails = mailsFor(es.business);
	expect(esMails.length - beforeEs === 1, `the Spanish request wrote ${esMails.length - beforeEs} mails, not 1`);
	const mailEs = esMails[0].text;
	expect(mailEs.includes(`To: ${INBOX}`), "the mail is not to qa-inbox@example.com");
	expect(mailEs.includes(`Reply-To: ${es.email}`), "the mail has no Reply-To with the visitor's address");
	expect(mailEs.includes(`Subject: Target access request: ${es.business}`), "the subject is not Target access request: <company>");
	for (const line of [`Name: ${es.name}`, `Company or team: ${es.business}`, `Email: ${es.email}`, `Phone: ${es.phone}`, "Language: Spanish"]) {
		expect(mailEs.includes(line), `the mail lacks "${line}"`);
	}
	expect(mailEs.includes(es.use), "the mail lacks the text of the use");
	expect(/Time: \d{4}-\d{2}-\d{2}T/.test(mailEs), "the mail lacks the time");

	const en = validRequest("EN", { language: "en", phone: "" });
	const visitorEn = newVisitor();
	const sentEn = await call("POST", "/api/access-requests", { body: en, headers: { "cf-connecting-ip": visitorEn } });
	expect(sentEn.status === 200 && sentEn.json?.ok === true, `the English request answered ${sentEn.status}`);
	const enMails = mailsFor(en.business);
	expect(enMails.length === 1, `the English request wrote ${enMails.length} mails, not 1`);
	const mailEn = enMails[0].text;
	expect(mailEn.includes(`Reply-To: ${en.email}`) && mailEn.includes("Language: English"), "the English mail lacks its Reply-To or language");
	expect(mailEn.includes("Phone: (none)"), "the English mail without a phone does not say so");
	return "one mail for each of two visitors, to qa-inbox@example.com, with the visitor's address as Reply-To and every field";
}

/** C4: each wrong request is answered with its code, and writes no mail. */
async function c4() {
	const cases = [
		["name is required", { name: "" }, { name: "required" }],
		["name is too long", { name: "x".repeat(101) }, { name: "tooLong" }],
		["name has a line break", { name: "QA\nBcc: spam@example.com" }, { name: "invalid" }],
		["company is required", { business: "" }, { business: "required" }],
		["company is too long", { business: "x".repeat(121) }, { business: "tooLong" }],
		["company has a line break", { business: "QA\r\nBcc: spam@example.com" }, { business: "invalid" }],
		["e-mail is required", { email: "" }, { email: "required" }],
		["e-mail has no domain", { email: "qa@example" }, { email: "invalid" }],
		["e-mail has a line break", { email: "qa@example.com\r\nBcc: spam@example.com" }, { email: "invalid" }],
		["e-mail is too long", { email: `${"a".repeat(250)}@x.com` }, { email: "tooLong" }],
		["phone is not a phone", { phone: "llama-me" }, { phone: "invalid" }],
		["phone is too long", { phone: "1".repeat(41) }, { phone: "tooLong" }],
		["use is required", { use: "" }, { use: "required" }],
		["use is too long", { use: "x".repeat(2001) }, { use: "tooLong" }],
		["use has a control character", { use: "QA\u0007use" }, { use: "invalid" }],
		["language is unknown", { language: "fr" }, { language: "invalid" }],
		["language is missing", { language: undefined }, { language: "required" }],
	];
	let index = 0;
	for (const [label, change, errors] of cases) {
		index += 1;
		const body = validRequest(`C4-${index}`, change);
		const r = await call("POST", "/api/access-requests", { body, headers: { "cf-connecting-ip": newVisitor() } });
		expect(r.status === 400, `${label}: answered ${r.status}, not 400`);
		expect(JSON.stringify(r.json) === JSON.stringify({ errors }), `${label}: the errors are ${JSON.stringify(r.json)}`);
		expect(mailsFor(body.business).length === 0, `${label}: a mail was written`);
	}
	const notJson = await call("POST", "/api/access-requests", { body: `{${MARKER}-not-json`, raw: true, headers: { "cf-connecting-ip": newVisitor() } });
	expect(notJson.status === 400 && notJson.json?.errors?.body === "invalid", `a body that is not JSON answered ${notJson.status}`);
	const bigRequest = validRequest("C4-big");
	const big = JSON.stringify({ ...bigRequest, use: "x".repeat(20000) });
	const tooBig = await call("POST", "/api/access-requests", { body: big, raw: true, headers: { "cf-connecting-ip": newVisitor() } });
	expect(tooBig.status === 413, `a body over 16 KB answered ${tooBig.status}, not 413`);
	expect(mailsFor(bigRequest.business).length === 0, "the body over 16 KB wrote a mail");
	return `${cases.length} field codes, the line breaks, a body that is not JSON and one over 16 KB: each answered as stated, no mail`;
}

/** C5: a robot is answered 200 and sends nothing; another site is answered 403 and sends nothing. */
async function c5() {
	const robot = validRequest("ROBOT", { website: "http://spam.example" });
	const trapped = await call("POST", "/api/access-requests", { body: robot, headers: { "cf-connecting-ip": newVisitor() } });
	expect(trapped.status === 200 && trapped.json?.ok === true, `a filled website answered ${trapped.status}, not 200`);
	expect(mailsFor(robot.business).length === 0, "a filled website wrote a mail");

	const other = validRequest("OTHER");
	const origin = await call("POST", "/api/access-requests", { body: other, headers: { "cf-connecting-ip": newVisitor(), origin: "https://evil.example" } });
	expect(origin.status === 403, `a request from another site answered ${origin.status}, not 403`);
	const fetchSite = await call("POST", "/api/access-requests", { body: other, headers: { "cf-connecting-ip": newVisitor(), "sec-fetch-site": "cross-site" } });
	expect(fetchSite.status === 403, `a cross-site request answered ${fetchSite.status}, not 403`);
	expect(mailsFor(other.business).length === 0, "a request from another site wrote a mail");
	return "a filled website answered 200 and wrote nothing; requests from another site were answered 403 and wrote nothing";
}

/** C6: the fourth request of one visitor within the hour is refused; another visitor still gets through. */
async function c6() {
	const visitor = newVisitor();
	for (let i = 1; i <= 3; i += 1) {
		const body = validRequest(`C6-X${i}`);
		const r = await call("POST", "/api/access-requests", { body, headers: { "cf-connecting-ip": visitor } });
		expect(r.status === 200, `request ${i} of the visitor answered ${r.status}, not 200`);
		expect(mailsFor(body.business).length === 1, `request ${i} of the visitor wrote ${mailsFor(body.business).length} mails, not 1`);
	}
	const fourth = validRequest("C6-X4");
	const refused = await call("POST", "/api/access-requests", { body: fourth, headers: { "cf-connecting-ip": visitor } });
	expect(refused.status === 429, `the fourth request answered ${refused.status}, not 429`);
	expect(refused.json?.code === "visitor_limit", `the fourth request answered code ${refused.json?.code}, not visitor_limit`);
	expect(mailsFor(fourth.business).length === 0, "the refused request wrote a mail");
	const another = validRequest("C6-Y");
	const allowed = await call("POST", "/api/access-requests", { body: another, headers: { "cf-connecting-ip": newVisitor() } });
	expect(allowed.status === 200, `another visitor answered ${allowed.status}, not 200`);
	expect(mailsFor(another.business).length === 1, "another visitor's request wrote no single mail");
	return "three requests of one visitor sent one mail each; the fourth: 429 visitor_limit and no mail; another visitor: 200 and one mail";
}

const RUNNERS = { C1: c1, C2: c2, C3: c3, C4: c4, C5: c5, C6: c6 };

// --- Cleanup -------------------------------------------------------------------------------

/** Deletes the mails this run wrote, and nothing else: only those whose subject carries the run's marker. */
function cleanUp() {
	const removed = mailsWith(MARKER);
	for (const { file } of removed) fs.rmSync(path.join(OUTBOX, file), { force: true });
	const left = mailsWith(MARKER).length;
	return { removed: removed.length, left };
}

// --- Main ----------------------------------------------------------------------------------

async function main() {
	say(`public page QA ${RUN_ID} against ${BASE_URL.hostname}:${BASE_URL.port}`);
	let passed = 0;
	let failed = 0;
	for (const [id, title] of CASES) {
		const started = Date.now();
		let entry;
		try {
			const detail = await RUNNERS[id]();
			passed += 1;
			entry = { id, title, ok: true, detail, ms: Date.now() - started };
			say(`PASS ${id} ${title}`);
		} catch (err) {
			failed += 1;
			const reason = err instanceof CaseFailure ? err.message : `unexpected error: ${err?.message ?? err}`;
			entry = { id, title, ok: false, detail: reason, ms: Date.now() - started };
			say(`FAIL ${id} ${title}: ${reason}`);
		}
		results.cases.push(entry);
	}
	const cleanup = cleanUp();
	results.cleanup = cleanup;
	say(`CLEANUP removed=${cleanup.removed} left=${cleanup.left}`);
	results.summary = { planned: PLANNED, passed, failed };
	results.finishedAt = new Date().toISOString();
	writeResults();
	say(`QA SUMMARY planned=${PLANNED} passed=${passed} failed=${failed}`);
	process.exit(failed === 0 && cleanup.left === 0 ? 0 : 1);
}

main().catch((err) => {
	process.stderr.write(`api-cases.mjs: ${mask(err?.stack ?? err)}\n`);
	cleanUp();
	process.exit(1);
});
