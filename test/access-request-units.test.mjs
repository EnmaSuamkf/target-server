// The rules of the access form as plain functions: the visitor and its /64, the other-site check,
// the two limits with their boundaries and their give-back, and the mail's text. The same
// requests against the real server are in access-request-api.test.mjs. Run with:
//   node --test test/access-request-units.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
	accessRequestMail,
	createDailyLimit,
	createVisitorLimit,
	errorName,
	ipv6Prefix64,
	isFromAnotherSite,
	parseObject,
	visitorOf,
} from "../landing/access-request.mjs";

const HOUR = 60 * 60 * 1000;

test("ipv6Prefix64 writes the first 64 bits in full, whatever the way the address is written", () => {
	assert.equal(ipv6Prefix64("2001:db8:1:2::1"), "2001:0db8:0001:0002");
	assert.equal(ipv6Prefix64("2001:DB8:1:2:FFFF::9"), "2001:0db8:0001:0002");
	assert.equal(ipv6Prefix64("2001:db8:1:2:3:4:5:6"), "2001:0db8:0001:0002");
	assert.equal(ipv6Prefix64("2001:db8::"), "2001:0db8:0000:0000");
	assert.equal(ipv6Prefix64("::1"), "0000:0000:0000:0000");
	assert.equal(ipv6Prefix64("fe80::1:2:3:4"), "fe80:0000:0000:0000");
});

test("visitorOf: the CF-Connecting-IP header, then the socket; IPv4-mapped is IPv4; X-Forwarded-For is never used", () => {
	assert.equal(visitorOf({ "cf-connecting-ip": "198.51.100.7" }, "10.0.0.1"), "v4:198.51.100.7");
	assert.equal(visitorOf({}, "198.51.100.8"), "v4:198.51.100.8");
	assert.equal(visitorOf({ "cf-connecting-ip": "not-an-ip" }, "198.51.100.9"), "v4:198.51.100.9", "an invalid header is not a visitor");
	assert.equal(visitorOf({ "cf-connecting-ip": "::ffff:198.51.100.7" }, "10.0.0.1"), "v4:198.51.100.7");
	assert.equal(visitorOf({ "x-forwarded-for": "203.0.113.1" }, "198.51.100.10"), "v4:198.51.100.10");
	assert.equal(visitorOf({ "cf-connecting-ip": "2001:db8:1:2::1" }, "10.0.0.1"), "v6:2001:0db8:0001:0002");
	assert.equal(visitorOf({}, undefined), "unknown");
	assert.equal(visitorOf({ "cf-connecting-ip": "fe80::1%eth0" }, "not-an-address"), "unknown", "a zone is not a visitor");
});

test("isFromAnotherSite: the browser's own statements decide, and a request with none is not from a page", () => {
	const host = "targetworkflows.com";
	assert.equal(isFromAnotherSite({ host, origin: "https://targetworkflows.com" }), false);
	assert.equal(isFromAnotherSite({ host, origin: "https://evil.example" }), true);
	assert.equal(isFromAnotherSite({ host, origin: "https://targetworkflows.com.evil.example" }), true);
	assert.equal(isFromAnotherSite({ host, origin: "http://targetworkflows.com", "x-forwarded-proto": "https" }), true, "downgraded to plain http behind the edge");
	assert.equal(isFromAnotherSite({ host, origin: "https://targetworkflows.com", "x-forwarded-proto": "https, http" }), false);
	assert.equal(isFromAnotherSite({ host, origin: "not a url" }), true);
	assert.equal(isFromAnotherSite({ host, "sec-fetch-site": "cross-site" }), true);
	assert.equal(isFromAnotherSite({ host, "sec-fetch-site": "same-site" }), true);
	assert.equal(isFromAnotherSite({ host, "sec-fetch-site": "same-origin" }), false);
	assert.equal(isFromAnotherSite({ host, "sec-fetch-site": "none" }), false);
	assert.equal(isFromAnotherSite({ host }), false, "no browser header: not a page");
});

test("the visitor limit: three in the hour, the hour ends exactly one hour after the first, and a give-back frees its place", () => {
	const limit = createVisitorLimit({ secret: Buffer.alloc(32, 1) });
	const t0 = 1_000_000;
	const first = limit.take("v4:198.51.100.1", t0);
	assert.ok(first);
	assert.ok(limit.take("v4:198.51.100.1", t0 + 1));
	assert.ok(limit.take("v4:198.51.100.1", t0 + 2));
	assert.equal(limit.take("v4:198.51.100.1", t0 + 3), null, "the fourth in the hour");
	assert.ok(limit.take("v4:198.51.100.2", t0 + 3), "another visitor has its own");
	assert.equal(limit.take("v4:198.51.100.1", t0 + HOUR - 1), null, "one millisecond before the hour ends");
	first(); // the first one was not sent: it gives its place back
	assert.ok(limit.take("v4:198.51.100.1", t0 + HOUR - 1), "the give-back frees a place");
	assert.equal(limit.take("v4:198.51.100.1", t0 + HOUR - 1), null, "and it is the only one");
});

test("the visitor limit keeps hashes, with a key of its own: two limits do not share a key, and the key is not the address", () => {
	const one = createVisitorLimit();
	const two = createVisitorLimit();
	one.take("v4:198.51.100.3", 0);
	two.take("v4:198.51.100.3", 0);
	const [keyOne] = one.keys();
	const [keyTwo] = two.keys();
	assert.notEqual(keyOne, keyTwo, "a new process has a new key");
	assert.equal(keyOne.includes("198.51"), false);
	assert.match(keyOne, /^[A-Za-z0-9_-]{43}$/);
});

test("the visitor limit forgets what has ended", () => {
	const limit = createVisitorLimit({ secret: Buffer.alloc(32, 2) });
	limit.take("v4:198.51.100.4", 0);
	limit.take("v4:198.51.100.5", 10);
	assert.equal(limit.keys().length, 2);
	limit.prune(HOUR);
	assert.equal(limit.keys().length, 1, "the first visitor's hour has ended");
	limit.prune(HOUR + 10);
	assert.equal(limit.keys().length, 0);
});

test("the daily limit: twenty a UTC day, the count starts again at the next UTC midnight, and a give-back frees a place of the same day", () => {
	const day = createDailyLimit();
	const late = Date.UTC(2026, 5, 10, 23, 59, 59, 999);
	const givers = [];
	for (let i = 0; i < 20; i += 1) givers.push(day.take(late));
	assert.equal(day.take(late), null, "the twenty-first of the day");
	givers[19]();
	assert.ok(day.take(late), "a give-back frees a place");
	assert.equal(day.take(late), null);
	assert.ok(day.take(Date.UTC(2026, 5, 11, 0, 0, 0)), "the next UTC day starts again");
	assert.equal(day.count(), 1);
});

test("a give-back of an earlier day does not take a place from the day that is now", () => {
	const day = createDailyLimit();
	const giveBack = day.take(Date.UTC(2026, 5, 10, 12, 0, 0));
	day.take(Date.UTC(2026, 5, 11, 1, 0, 0));
	giveBack();
	assert.equal(day.count(), 1, "the count of the new day is untouched");
});

test("the mail lists every field, the language and the time, and its subject carries the company", () => {
	const mail = accessRequestMail(
		{ name: "QA-Ana", business: "QA-Bazar", email: "qa-ana@example.com", phone: "", use: "Línea uno.\nLínea dos.", language: "en" },
		Date.UTC(2026, 5, 10, 10, 0, 0, 5),
	);
	assert.equal(mail.subject, "Target access request: QA-Bazar");
	assert.equal(
		mail.text,
		[
			"Name: QA-Ana",
			"Company or team: QA-Bazar",
			"Email: qa-ana@example.com",
			"Phone: (none)",
			"Language: English",
			"Time: 2026-06-10T10:00:00.005Z",
			"",
			"What they want to build:",
			"Línea uno.",
			"Línea dos.",
			"",
		].join("\n"),
	);
});

test("parseObject and errorName never let an odd value through", () => {
	assert.equal(parseObject('{"a":1}')?.a, 1);
	assert.equal(parseObject("[1]"), null);
	assert.equal(parseObject("null"), null);
	assert.equal(parseObject("{bad"), null);
	assert.equal(errorName({ code: "EENVELOPE" }), "EENVELOPE");
	assert.equal(errorName({ name: "Error" }), "Error");
	assert.equal(errorName({ code: "has spaces and a quote\"" }), "unknown_error", "a message-like code is not written");
	assert.equal(errorName(new Error("rejected qa@example.com")), "Error", "the message itself is never used");
	assert.equal(errorName(undefined), "unknown_error");
});

test("the form's handler imports no database and no organization code, and the server answers it before any organization is resolved", async () => {
	const fs = await import("node:fs");
	const source = fs.readFileSync(new URL("../landing/access-request.mjs", import.meta.url), "utf8");
	const imports = [...source.matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]);
	assert.deepEqual(imports.sort(), ["../boot-guards.mjs", "../mailer.mjs", "./assets/access-rules.mjs", "node:crypto", "node:net"].sort());
	const server = fs.readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
	const route = server.indexOf('if (pathname === "/api/access-requests")');
	const resolve = server.indexOf("const orgId = await resolveRequestOrg(req, res, pathname);");
	const bump = server.indexOf("activityCache.bumpDataVersion(orgId);");
	assert.ok(route > 0 && resolve > route, "the form is answered before the organization is resolved");
	assert.ok(bump > resolve, "the activity cache is bumped only later, for the other routes");
});

test("a browser that says same-origin is the site's own page, whatever Host and Origin the proxy left", () => {
	const host = "127.0.0.1:8900";
	assert.equal(isFromAnotherSite({ host, origin: "https://www.example.org", "sec-fetch-site": "same-origin" }), false, "nginx rewrote Host: the page is still the site's own");
	assert.equal(isFromAnotherSite({ host, origin: "https://www.example.org" }), true, "without the browser's statement Origin must match Host");
});

test("the configured public origin is the site's own, behind a proxy that rewrites Host", () => {
	const host = "127.0.0.1:8900";
	assert.equal(isFromAnotherSite({ host, origin: "https://targetworkflows.com" }, "https://targetworkflows.com"), false);
	assert.equal(isFromAnotherSite({ host, origin: "https://evil.example" }, "https://targetworkflows.com"), true);
	assert.equal(isFromAnotherSite({ host, origin: "http://targetworkflows.com" }, "https://targetworkflows.com"), true, "another scheme is another origin");
});

test("the file outbox is refused on a public bind: the answer is 503 and nothing is sent", async () => {
	const http = await import("node:http");
	const { createAccessRequestHandler } = await import("../landing/access-request.mjs");
	const sent = [];
	const handle = createAccessRequestHandler({
		send: async (mail) => sent.push(mail),
		recipients: () => ({ contact: "qa-inbox@example.com", superuser: "" }),
		canDeliver: () => false,
	});
	const server = http.createServer(handle);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	try {
		const body = JSON.stringify({ name: "QA-Ana", business: "QA-Bazar", email: "qa-ana@example.com", phone: "", use: "QA-Vendo.", language: "es", website: "" });
		const call = () =>
			new Promise((resolve, reject) => {
				const req = http.request({ host: "127.0.0.1", port, path: "/", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (chunk) => (text += chunk));
					res.on("end", () => resolve({ status: res.statusCode, text }));
				});
				req.on("error", reject);
				req.end(body);
			});
		const refused = await call();
		assert.equal(refused.status, 503);
		assert.deepEqual(JSON.parse(refused.text), { code: "unavailable" });
		assert.equal(sent.length, 0, "no mail was sent");
		const allowed = createAccessRequestHandler({ send: async (mail) => sent.push(mail), recipients: () => ({ contact: "qa-inbox@example.com", superuser: "" }), canDeliver: () => true });
		server.removeAllListeners("request");
		server.on("request", allowed);
		assert.equal((await call()).status, 200, "with a delivering transport the request is accepted");
		assert.equal(sent.length, 1, "and one mail is sent");
		assert.equal(sent[0].replyTo, "qa-ana@example.com");
	} finally {
		server.close();
	}
});
