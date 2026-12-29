// The mailer's Reply-To, in each transport (file outbox, SMTP through nodemailer, Resend's HTTP
// API), and that the mails which have no Reply-To are exactly what they were. Run with:
//   node --test test/mailer-reply-to.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import test, { after } from "node:test";
import { outboxDir, sendMail, swapMailTransportForTests } from "../mailer.mjs";

const marker = `QA-reply-${crypto.randomBytes(4).toString("hex")}`;
const created = new Set();
const saved = swapMailTransportForTests(null);
const realFetch = globalThis.fetch;
const realLog = console.log;

after(() => {
	swapMailTransportForTests(saved);
	globalThis.fetch = realFetch;
	console.log = realLog;
	for (const file of created) fs.rmSync(file, { force: true });
});

const MAIL = { to: "qa-inbox@example.com", subject: `Target access request: ${marker}`, text: "Name: QA-Ana\nBody line." };

test("file outbox: with a Reply-To the header sits between To and Subject; without it the mail is what it was", async () => {
	swapMailTransportForTests({ name: "file" });
	const withReply = await sendMail({ ...MAIL, replyTo: "qa-ana@example.com" });
	const withoutReply = await sendMail({ ...MAIL, subject: `${MAIL.subject} (no reply)` });
	created.add(withReply.path);
	created.add(withoutReply.path);

	const reply = fs.readFileSync(withReply.path, "utf8");
	assert.equal(
		reply,
		[
			`From: ${"target-server@localhost"}`,
			"To: qa-inbox@example.com",
			"Reply-To: qa-ana@example.com",
			`Subject: ${MAIL.subject}`,
			"MIME-Version: 1.0",
			"Content-Type: text/plain; charset=utf-8",
			"",
			MAIL.text,
		].join("\r\n"),
	);

	const plain = fs.readFileSync(withoutReply.path, "utf8");
	assert.equal(
		plain,
		[
			"From: target-server@localhost",
			"To: qa-inbox@example.com",
			`Subject: ${MAIL.subject} (no reply)`,
			"MIME-Version: 1.0",
			"Content-Type: text/plain; charset=utf-8",
			"",
			MAIL.text,
		].join("\r\n"),
		"a mail without a Reply-To has no such header, as before",
	);
	assert.ok(withReply.path.startsWith(outboxDir()));
});

test("SMTP: the Reply-To goes to nodemailer as replyTo; without one the message has no replyTo at all", async () => {
	const calls = [];
	swapMailTransportForTests({ name: "smtp", transport: { sendMail: async (message) => calls.push(message) } });
	await sendMail({ ...MAIL, replyTo: "qa-ana@example.com" });
	await sendMail(MAIL);
	assert.equal(calls[0].replyTo, "qa-ana@example.com");
	assert.equal(calls[0].to, "qa-inbox@example.com");
	assert.equal(calls[0].subject, MAIL.subject);
	assert.equal(Object.hasOwn(calls[1], "replyTo"), false, "no Reply-To key for a mail that has none");
	// The message keeps the keys it always had (html is passed even when it is empty).
	assert.deepEqual(Object.keys(calls[1]).sort(), ["from", "html", "subject", "text", "to"]);
});

test("Resend: the Reply-To goes in the API body as reply_to; without one the body is as before", async () => {
	const bodies = [];
	globalThis.fetch = async (url, init) => {
		bodies.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
		return new Response(JSON.stringify({ id: "re_test" }), { status: 200, headers: { "content-type": "application/json" } });
	};
	swapMailTransportForTests({ name: "resend", resendApiKey: "re_test_key" });
	await sendMail({ ...MAIL, replyTo: "qa-ana@example.com" });
	await sendMail(MAIL);
	assert.equal(bodies[0].url, "https://api.resend.com/emails");
	assert.equal(bodies[0].auth, "Bearer re_test_key");
	assert.equal(bodies[0].body.reply_to, "qa-ana@example.com");
	assert.deepEqual(bodies[1].body, { from: "target-server@localhost", to: ["qa-inbox@example.com"], subject: MAIL.subject, text: MAIL.text });
});

test("the no-op transport keeps the recipient out of its log when asked, and keeps it otherwise", async () => {
	const lines = [];
	console.log = (...args) => lines.push(args.join(" "));
	try {
		swapMailTransportForTests({ name: "noop" });
		await sendMail({ ...MAIL, replyTo: "qa-ana@example.com", quietRecipient: true });
		await sendMail(MAIL);
	} finally {
		console.log = realLog;
	}
	assert.equal(lines[0].includes("qa-inbox@example.com"), false, "the recipient is hidden");
	assert.equal(lines[0].includes("(hidden)"), true);
	assert.match(lines[1], /to=qa-inbox@example\.com/, "without the option the log is as before");
});
