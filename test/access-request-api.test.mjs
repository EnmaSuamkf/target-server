// POST /api/access-requests against the real server (server.mjs), with real HTTP requests and a
// clock the test controls: every answer code, every field rule, the trap, another site, the
// 16 KB limit, the limits per visitor and per day, the /64 rule, the order of the recipients,
// the 503 without any, the Reply-To in the mail, that no database and no activity cache is
// touched, and that the logs carry no data of the visitor. Run with:
//   node --test test/access-request-api.test.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import test, { after, before } from "node:test";
import { DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD, login } from "./helpers.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-access-request-"));
// The server writes its mails to .mail-outbox of the working directory. This file has an outbox of its own, so the
// mails of the other test files, which run at the same time, are never counted here.
const repoDir = process.cwd();
process.chdir(tmpDir);
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_LANDING = "1";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";
process.env.CONTACT_TO_EMAIL = "qa-inbox@example.com";
delete process.env.TARGET_SUPERUSER_EMAIL;
delete process.env.TARGET_PUBLIC_URL;
delete process.env.RENDER_EXTERNAL_URL;

const { server } = await import("../server.mjs");
const mailer = await import("../mailer.mjs");
const access = await import("../landing/access-request.mjs");
if (!server.listening) await once(server, "listening");
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const OUTBOX = mailer.outboxDir();

/** The number of mails in this file's outbox. */
const outboxCount = () => fs.readdirSync(OUTBOX).filter((file) => file.endsWith(".eml")).length;

/** A clock the test moves: the handler reads it on every request. */
const HOUR = 60 * 60 * 1000;
let clock = Date.UTC(2026, 5, 10, 10, 0, 0);
access.setAccessRequestClockForTests(() => clock);
access.resetAccessRequestsForTests();

const created = new Set();
after(() => {
	for (const file of created) fs.rmSync(path.join(OUTBOX, file), { force: true });
	process.chdir(repoDir);
	server.close();
});

/** One real request. `body` is an object (sent as JSON) or a text (sent as it is). */
function post(body, { headers = {}, ip, chunked = false, cookie } = {}) {
	return new Promise((resolve, reject) => {
		const payload = typeof body === "string" ? body : JSON.stringify(body);
		const head = { "content-type": "application/json", ...headers };
		if (ip) head["cf-connecting-ip"] = ip;
		if (cookie) head.cookie = cookie;
		if (!chunked) head["content-length"] = Buffer.byteLength(payload);
		const req = http.request({ host: "127.0.0.1", port, path: "/api/access-requests", method: "POST", headers: head }, (res) => {
			let data = "";
			res.setEncoding("utf8");
			res.on("data", (chunk) => (data += chunk));
			res.on("end", () => {
				let json = null;
				try {
					json = JSON.parse(data);
				} catch {
					// not JSON
				}
				resolve({ status: res.statusCode, headers: res.headers, json, text: data });
			});
		});
		req.on("error", reject);
		if (chunked) {
			const bytes = Buffer.from(payload);
			for (let at = 0; at < bytes.length; at += 4096) req.write(bytes.subarray(at, at + 4096));
			req.end();
		} else {
			req.end(payload);
		}
	});
}

const runId = crypto.randomBytes(3).toString("hex");
let counter = 0;
/** A valid request with its own business name, so that its mail can be found in the outbox. */
function validFor(tag, extra = {}) {
	counter += 1;
	return {
		name: "QA-Ana",
		business: `QA-${runId}-${tag}-${counter}`,
		email: "qa-ana@example.com",
		phone: "+34 600 123 456",
		use: "QA-Vendo por mayor.",
		language: "es",
		website: "",
		...extra,
	};
}

/** The mails of this test run that carry the marker: their contents, found in the outbox. */
function mailsWith(marker) {
	return fs
		.readdirSync(OUTBOX)
		.filter((file) => file.endsWith(".eml"))
		.map((file) => ({ file, text: fs.readFileSync(path.join(OUTBOX, file), "utf8") }))
		.filter(({ text }) => text.includes(marker));
}

function rememberMailsWith(marker) {
	for (const { file } of mailsWith(marker)) created.add(file);
}

/** Captures what the server writes to the console while `fn` runs. */
async function captureLogs(fn) {
	const lines = [];
	const saved = { log: console.log, error: console.error, warn: console.warn };
	console.log = (...args) => lines.push(args.join(" "));
	console.error = (...args) => lines.push(args.join(" "));
	console.warn = (...args) => lines.push(args.join(" "));
	try {
		await fn();
	} finally {
		Object.assign(console, saved);
	}
	return lines.join("\n");
}

// --- the answers of the form, one by one ------------------------------------------------------

test("a valid request is answered 200 and one mail goes to CONTACT_TO_EMAIL, with the visitor's address as Reply-To", async () => {
	const body = validFor("valid");
	const before = mailsWith(body.business).length;
	const r = await post(body, { ip: "198.51.100.10" });
	assert.equal(r.status, 200, r.text);
	assert.deepEqual(r.json, { ok: true });
	assert.equal(r.headers["cache-control"], "no-store");
	const mails = mailsWith(body.business);
	rememberMailsWith(body.business);
	assert.equal(mails.length - before, 1, "exactly one mail");
	const { text } = mails[0];
	assert.match(text, /^From: /m);
	assert.match(text, /^To: qa-inbox@example\.com$/m);
	assert.match(text, /^Reply-To: qa-ana@example\.com$/m, "the visitor's address is the Reply-To");
	assert.match(text, new RegExp(`^Subject: Target access request: ${body.business}$`, "m"));
	for (const line of ["Name: QA-Ana", `Company or team: ${body.business}`, "Email: qa-ana@example.com", "Phone: +34 600 123 456", "Language: Spanish", "What they want to build:", "QA-Vendo por mayor."]) {
		assert.ok(text.includes(line), `the mail has "${line}"`);
	}
	assert.match(text, /Time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/, "the mail has the time");
});

test("an English request without a phone: the mail says English and no phone", async () => {
	const body = validFor("english", { language: "en", phone: "" });
	const r = await post(body, { ip: "198.51.100.11" });
	assert.equal(r.status, 200, r.text);
	const [mail] = mailsWith(body.business);
	rememberMailsWith(body.business);
	assert.match(mail.text, /^Language: English$/m);
	assert.match(mail.text, /^Phone: \(none\)$/m);
});

test("each field rule answers 400 with its code, and sends nothing", async () => {
	const cases = [
		[{ name: "" }, { name: "required" }],
		[{ name: "x".repeat(101) }, { name: "tooLong" }],
		[{ name: "QA\nBcc: spam@example.com" }, { name: "invalid" }],
		[{ business: "" }, { business: "required" }],
		[{ business: "x".repeat(121) }, { business: "tooLong" }],
		[{ business: "QA\r\nX: y" }, { business: "invalid" }],
		[{ email: "" }, { email: "required" }],
		[{ email: "ana@example" }, { email: "invalid" }],
		[{ email: "ana@example.c" }, { email: "invalid" }],
		[{ email: "a,b@example.com" }, { email: "invalid" }],
		[{ email: "<ana@example.com>" }, { email: "invalid" }],
		[{ email: `${"a".repeat(65)}@example.com` }, { email: "invalid" }],
		[{ email: `${"a".repeat(250)}@x.com` }, { email: "tooLong" }],
		[{ email: "ana@example.com\r\nBcc: spam@example.com" }, { email: "invalid" }],
		[{ phone: "12345" }, { phone: "invalid" }],
		[{ phone: "llama-me" }, { phone: "invalid" }],
		[{ phone: "1".repeat(41) }, { phone: "tooLong" }],
		[{ use: "" }, { use: "required" }],
		[{ use: "x".repeat(2001) }, { use: "tooLong" }],
		[{ use: "A\u0007B" }, { use: "invalid" }],
		[{ language: "fr" }, { language: "invalid" }],
		[{ language: undefined }, { language: "required" }],
	];
	for (const [change, errors] of cases) {
		const body = validFor("rules", change);
		// Every mail of this file's outbox counts here: a wrong request must leave the outbox as it was.
		const before = outboxCount();
		const r = await post(body, { ip: "198.51.100.12" });
		assert.equal(r.status, 400, `${JSON.stringify(change).slice(0, 80)} → ${r.text.slice(0, 160)}`);
		assert.deepEqual(r.json, { errors }, JSON.stringify(change).slice(0, 80));
		assert.equal(outboxCount(), before, "no mail for a wrong request");
	}
});

test("a body that is not a JSON object is answered 400 with the body error, and sends nothing", async () => {
	for (const text of ["{not json", "[1,2]", "42", "null", ""]) {
		const r = await post(text, { ip: "198.51.100.13" });
		assert.equal(r.status, 400, text);
		assert.deepEqual(r.json, { errors: { body: "invalid" } });
	}
});

test("the trap: a filled website is answered 200, and nothing is sent or counted", async () => {
	const body = validFor("trap", { website: "http://spam.example", email: "not-an-email" });
	const before = mailsWith(body.business).length;
	const r = await post(body, { ip: "198.51.100.14" });
	assert.equal(r.status, 200);
	assert.deepEqual(r.json, { ok: true });
	assert.equal(mailsWith(body.business).length, before, "no mail for a robot");
});

test("another site is answered 403 and nothing is sent; the same site and a request with no browser headers are let through", async () => {
	const body = validFor("site");
	const before = mailsWith(body.business).length;
	assert.equal((await post(body, { ip: "198.51.100.15", headers: { origin: "https://evil.example" } })).status, 403);
	assert.equal((await post(body, { ip: "198.51.100.15", headers: { "sec-fetch-site": "cross-site" } })).status, 403);
	assert.equal((await post(body, { ip: "198.51.100.15", headers: { "sec-fetch-site": "same-site" } })).status, 403);
	assert.equal((await post(body, { ip: "198.51.100.15", headers: { origin: "null" } })).status, 403);
	assert.equal(mailsWith(body.business).length, before, "no mail from another site");
	const sameSite = await post(body, { ip: "198.51.100.15", headers: { origin: base, "sec-fetch-site": "same-origin" } });
	assert.equal(sameSite.status, 200, "the page's own origin is let through");
	rememberMailsWith(body.business);
	assert.equal((await post(validFor("nobrowser"), { ip: "198.51.100.16" })).status, 200, "curl-like requests are let through");
});

test("a body over 16 KB is answered 413, with and without Content-Length, and nothing is sent", async () => {
	const big = JSON.stringify({ ...validFor("big"), use: "x".repeat(20000) });
	assert.ok(Buffer.byteLength(big) > 16 * 1024);
	const declared = await post(big, { ip: "198.51.100.17" });
	assert.equal(declared.status, 413);
	const streamed = await post(big, { ip: "198.51.100.17", chunked: true });
	assert.equal(streamed.status, 413);
	assert.deepEqual(streamed.json, { error: "too_large" });
});

test("a body of exactly 16 KB is read: it is answered by the rules, not by the size", async () => {
	const body = validFor("exact");
	const head = JSON.stringify(body).slice(0, -1);
	const padded = `${head}${" ".repeat(16 * 1024 - Buffer.byteLength(head) - 1)}}`;
	assert.equal(Buffer.byteLength(padded), 16 * 1024);
	const r = await post(padded, { ip: "198.51.100.18" });
	assert.equal(r.status, 200, r.text);
	rememberMailsWith(body.business);
});

test("the answers do not depend on a session: a broken cookie gets the same answer", async () => {
	const body = validFor("cookie");
	const r = await post(body, { ip: "198.51.100.19", cookie: "target_auth=broken" });
	assert.equal(r.status, 200, r.text);
	rememberMailsWith(body.business);
});

// --- the limits, with a clock the test moves --------------------------------------------------

test("per visitor: the fourth request in an hour is 429 visitor_limit, another visitor still gets through, and the hour ends", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 10, 10, 0, 0);
	const ip = "198.51.100.30";
	for (let i = 0; i < 3; i += 1) assert.equal((await post(validFor("visitor"), { ip })).status, 200);
	const fourth = validFor("visitor-fourth");
	const blocked = await post(fourth, { ip });
	assert.equal(blocked.status, 429);
	assert.deepEqual(blocked.json, { code: "visitor_limit" });
	assert.equal(mailsWith(fourth.business).length, 0, "the refused request sends no mail");
	assert.equal((await post(validFor("other"), { ip: "198.51.100.31" })).status, 200, "another visitor is not affected");

	clock += HOUR - 1;
	assert.equal((await post(validFor("still"), { ip })).status, 429, "one millisecond before the hour ends: still refused");
	clock += 1;
	assert.equal((await post(validFor("again"), { ip })).status, 200, "the hour has ended: allowed again");
});

test("per server: the 21st request of the UTC day is 429 daily_limit, and the next UTC day starts again", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 11, 9, 0, 0);
	for (let i = 0; i < 20; i += 1) {
		assert.equal((await post(validFor("day"), { ip: `198.51.100.${100 + i}` })).status, 200, `request ${i + 1} of the day`);
	}
	const refused = await post(validFor("day-21"), { ip: "198.51.100.150" });
	assert.equal(refused.status, 429);
	assert.deepEqual(refused.json, { code: "daily_limit" }, "the day is full, whichever visitor asks");
	clock = Date.UTC(2026, 5, 12, 0, 0, 0);
	assert.equal((await post(validFor("next-day"), { ip: "198.51.100.150" })).status, 200, "the count ends with its day");
});

test("a request whose mail did not go out does not count, neither for the visitor nor for the day", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 13, 9, 0, 0);
	const mailer2 = await import("../mailer.mjs");
	const ip = "198.51.100.40";
	const failing = {
		name: "smtp",
		transport: { sendMail: async () => { throw Object.assign(new Error("rejected qa-ana@example.com"), { code: "EENVELOPE" }); } },
	};
	const saved = mailer2.swapMailTransportForTests(failing);
	try {
		for (let i = 0; i < 3; i += 1) {
			const r = await post(validFor("failed"), { ip });
			assert.equal(r.status, 503, "the mail failed");
			assert.deepEqual(r.json, { code: "unavailable" });
		}
	} finally {
		mailer2.swapMailTransportForTests(saved);
	}
	for (let i = 0; i < 3; i += 1) assert.equal((await post(validFor("after-fail"), { ip })).status, 200, `request ${i + 1} after the failures`);
	assert.equal((await post(validFor("fourth-after-fail"), { ip })).status, 429, "now the three sent requests are the limit");
	// The day so far has the three sent requests of this visitor. Seventeen more visitors fill it to twenty:
	// they could not all get through if the three failures had counted too.
	for (let i = 0; i < 17; i += 1) {
		assert.equal((await post(validFor("day-other"), { ip: `198.51.100.${200 + i}` })).status, 200, `day request ${i + 4} of 20`);
	}
	const refused = await post(validFor("day-21"), { ip: "198.51.100.230" });
	assert.equal(refused.status, 429, "the twenty-first of the day is refused");
	assert.deepEqual(refused.json, { code: "daily_limit" });
});

test("IPv6 counts by its /64: the addresses of one /64 are one visitor, another /64 is another visitor", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 14, 9, 0, 0);
	assert.equal((await post(validFor("v6a"), { ip: "2001:db8:1:2::1" })).status, 200);
	assert.equal((await post(validFor("v6b"), { ip: "2001:db8:1:2:ffff::9" })).status, 200);
	assert.equal((await post(validFor("v6c"), { ip: "2001:db8:1:2:1234:5678::7" })).status, 200);
	assert.equal((await post(validFor("v6d"), { ip: "2001:db8:1:2:abcd::1" })).status, 429, "the fourth address of the same /64");
	assert.equal((await post(validFor("v6-other"), { ip: "2001:db8:1:3::1" })).status, 200, "another /64 is another visitor");
	assert.equal((await post(validFor("v4mapped"), { ip: "::ffff:198.51.100.77" })).status, 200);
	assert.equal((await post(validFor("v4"), { ip: "198.51.100.77" })).status, 200, "the mapped IPv4 address is the same visitor");
});

test("X-Forwarded-For is not the visitor: changing it does not give a new allowance", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 14, 12, 0, 0);
	const ip = "198.51.100.50";
	for (let i = 0; i < 3; i += 1) assert.equal((await post(validFor("xff"), { ip, headers: { "x-forwarded-for": `203.0.113.${i}` } })).status, 200);
	assert.equal((await post(validFor("xff-4"), { ip, headers: { "x-forwarded-for": "203.0.113.99" } })).status, 429);
});

test("the stored visitors are hashes with a key of the process: no address is kept", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 14, 13, 0, 0);
	const body = validFor("hash");
	const ip = "198.51.100.60";
	assert.equal((await post(body, { ip })).status, 200);
	rememberMailsWith(body.business);
	const keys = access.storedVisitorKeysForTests();
	assert.equal(keys.length, 1);
	for (const key of keys) {
		assert.match(key, /^[A-Za-z0-9_-]{43}$/, "a SHA-256 digest in base64url");
		assert.ok(!key.includes("198.51"), "no address in the key");
	}
});

// --- the recipients, and the 503 without any -------------------------------------------------

test("the mail goes to CONTACT_TO_EMAIL first, then to TARGET_SUPERUSER_EMAIL, and without either the answer is 503 and nothing is counted", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 15, 9, 0, 0);
	const savedContact = process.env.CONTACT_TO_EMAIL;
	const savedSuper = process.env.TARGET_SUPERUSER_EMAIL;
	try {
		process.env.TARGET_SUPERUSER_EMAIL = "qa-super@example.com";
		const first = validFor("order-contact");
		assert.equal((await post(first, { ip: "198.51.100.70" })).status, 200);
		rememberMailsWith(first.business);
		assert.match(mailsWith(first.business)[0].text, /^To: qa-inbox@example\.com$/m, "CONTACT_TO_EMAIL first");

		delete process.env.CONTACT_TO_EMAIL;
		const second = validFor("order-superuser");
		assert.equal((await post(second, { ip: "198.51.100.71" })).status, 200);
		rememberMailsWith(second.business);
		assert.match(mailsWith(second.business)[0].text, /^To: qa-super@example\.com$/m, "then TARGET_SUPERUSER_EMAIL");

		delete process.env.TARGET_SUPERUSER_EMAIL;
		const logs = await captureLogs(async () => {
			for (let i = 0; i < 5; i += 1) {
				const r = await post(validFor("none"), { ip: "198.51.100.72" });
				assert.equal(r.status, 503, "no recipient: 503");
				assert.deepEqual(r.json, { code: "unavailable" });
			}
		});
		assert.match(logs, /no recipient configured/);
		process.env.CONTACT_TO_EMAIL = "qa-inbox@example.com";
		for (let i = 0; i < 3; i += 1) assert.equal((await post(validFor("none-after"), { ip: "198.51.100.72" })).status, 200, "the 503s did not count");
	} finally {
		if (savedContact === undefined) delete process.env.CONTACT_TO_EMAIL;
		else process.env.CONTACT_TO_EMAIL = savedContact;
		if (savedSuper === undefined) delete process.env.TARGET_SUPERUSER_EMAIL;
		else process.env.TARGET_SUPERUSER_EMAIL = savedSuper;
	}
});

// --- nothing written, nothing touched -----------------------------------------------------

test("the form writes to no database and does not touch the activity cache", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 16, 9, 0, 0);
	const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
	const dbs = [process.env.TARGET_SERVER_DB, process.env.TARGET_CONTROL_DB];

	// Logging in writes a row: the files are read after it, and only the form's requests are compared.
	const cookie = await login(base);
	const stats = (await fetch(`${base}/api/stats`, { headers: { cookie } })).headers.get("x-target-cache");
	assert.equal(stats, "miss", "the first read fills the cache");
	assert.equal((await fetch(`${base}/api/stats`, { headers: { cookie } })).headers.get("x-target-cache"), "hit");
	const before = dbs.map(hash);

	const body = validFor("nowrite");
	assert.equal((await post(body, { ip: "198.51.100.80" })).status, 200);
	rememberMailsWith(body.business);
	assert.equal((await post(validFor("nowrite-2"), { ip: "198.51.100.81", headers: { origin: "https://evil.example" } })).status, 403);
	assert.equal((await post(validFor("nowrite-3"), { ip: "198.51.100.82", cookie: "target_auth=broken" })).status, 200);

	assert.equal((await fetch(`${base}/api/stats`, { headers: { cookie } })).headers.get("x-target-cache"), "hit", "the cache was not bumped by the form");
	assert.deepEqual(dbs.map(hash), before, "no database file changed");
});

// --- the logs carry no data of the visitor ---------------------------------------------------

test("the logs say what failed and carry no data of the visitor, the recipient or a key", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 17, 9, 0, 0);
	const secretEmail = "qa-visitor-secret@example.com";
	const secretBusiness = `QA-LOGS-${runId}`;
	const mailer2 = await import("../mailer.mjs");
	const failing = {
		name: "smtp",
		transport: { sendMail: async () => { throw Object.assign(new Error(`Recipient ${process.env.CONTACT_TO_EMAIL} rejected for ${secretEmail}`), { code: "EENVELOPE" }); } },
	};
	const saved = mailer2.swapMailTransportForTests(failing);
	let logs;
	try {
		logs = await captureLogs(async () => {
			await post({ ...validFor("logs"), email: secretEmail, business: secretBusiness, name: "QA-Secret-Name", use: "QA-Secret-Use" }, { ip: "198.51.100.90" });
			await post({ ...validFor("logs-2"), email: secretEmail, name: "QA-Secret-Name" }, { ip: "198.51.100.91", headers: { origin: "https://evil.example" } });
		});
	} finally {
		mailer2.swapMailTransportForTests(saved);
	}
	assert.match(logs, /access request: not sent \(EENVELOPE\)/, "the log says what failed");
	for (const secret of [secretEmail, "QA-Secret-Name", secretBusiness, "QA-Secret-Use", "198.51.100.90", "qa-inbox@example.com", "rejected"]) {
		assert.ok(!logs.includes(secret), `the logs do not carry "${secret}"`);
	}
});

test("the logs of a successful request carry no data of the visitor either", async () => {
	access.resetAccessRequestsForTests();
	clock = Date.UTC(2026, 5, 17, 10, 0, 0);
	const body = validFor("logs-ok", { email: "qa-visitor-quiet@example.com", name: "QA-Quiet-Name" });
	let status;
	const logs = await captureLogs(async () => {
		status = (await post(body, { ip: "198.51.100.92" })).status;
	});
	rememberMailsWith(body.business);
	assert.equal(status, 200);
	assert.ok(!logs.includes("qa-visitor-quiet@example.com") && !logs.includes("QA-Quiet-Name") && !logs.includes("198.51.100.92"), logs);
	assert.ok(!logs.includes("qa-inbox@example.com"), "the recipient is not logged either");
});
