/**
 * Encoded /ingest batches (ingest-encoding.mjs): a hub that sees
 * `ingest_encodings` in server_capabilities sends its events gzip+base64-encoded,
 * so an edge WAF cannot block agent transcripts that contain shell commands.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import test, { after, before } from "node:test";
import { once } from "node:events";
import { login } from "./helpers.mjs";
import { decodeIngestBatch } from "../ingest-encoding.mjs";

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "target-server-test-")), "t.db");
process.env.TARGET_SERVER_DB = tmpDb;
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";

const { server } = await import("../server.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = "";

before(async () => {
	cookie = await login(base);
});

after(() => server.close());

const encode = (events) => gzipSync(Buffer.from(JSON.stringify(events), "utf8")).toString("base64");

function events(prefix) {
	const now = new Date().toISOString();
	return [
		{ id: `${prefix}-1`, kind: "workflow.created", workflow_id: `${prefix}-wf`, created_at: now, data: { name: `${prefix} demo` } },
		{
			id: `${prefix}-2`,
			kind: "conversation.snapshot",
			workflow_id: `${prefix}-wf`,
			created_at: now,
			// The kind of transcript text the edge WAF blocks in a plain body.
			data: { mode: "full", turns: 2, text: "confirm with `curl -s http://localhost:3000/` and then `rm -rf dist`" },
		},
	];
}

function envelope(overrides) {
	return { batch_id: "b-enc", instance_id: "inst-encoded", version: "0.2.0", schema_version: 1, sent_at: new Date().toISOString(), ...overrides };
}

async function ingest(body) {
	const res = await fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	return { status: res.status, body: await res.json() };
}

test("a gzip+base64 batch is decoded, stored and readable like a plain one", async () => {
	const res = await ingest(envelope({ events_encoding: "gzip+base64", events_encoded: encode(events("enc")) }));
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.accepted.sort(), ["enc-1", "enc-2"]);
	assert.equal(res.body.rejected.length, 0);

	const list = await fetch(`${base}/api/events?workflow=enc-wf&kind=conversation.snapshot`, { headers: { cookie } });
	assert.equal(list.status, 200);
	const stored = await list.json();
	const rows = stored.events ?? stored;
	assert.equal(rows.length, 1);
	const data = typeof rows[0].data === "string" ? JSON.parse(rows[0].data) : rows[0].data;
	assert.match(data.text, /curl -s http:\/\/localhost:3000/);
});

test("re-sending the same encoded batch is idempotent", async () => {
	const res = await ingest(envelope({ events_encoding: "gzip+base64", events_encoded: encode(events("enc")) }));
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.accepted.sort(), ["enc-1", "enc-2"]);
	const list = await fetch(`${base}/api/events?workflow=enc-wf`, { headers: { cookie } });
	const stored = await list.json();
	assert.equal((stored.events ?? stored).length, 2);
});

test("plain batches keep working unchanged", async () => {
	const res = await ingest(envelope({ events: events("plain") }));
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.accepted.sort(), ["plain-1", "plain-2"]);
});

test("an unknown encoding, broken data or both fields at once are refused with 400 and store nothing", async () => {
	const cases = [
		[{ events_encoding: "brotli+base64", events_encoded: encode(events("bad-a")) }, "unsupported_events_encoding"],
		[{ events_encoding: "gzip+base64", events_encoded: "not base64 !!" }, "invalid_events_encoded"],
		[{ events_encoding: "gzip+base64", events_encoded: Buffer.from("not gzip").toString("base64") }, "invalid_events_encoded"],
		[{ events_encoding: "gzip+base64", events_encoded: gzipSync(Buffer.from('{"not":"an array"}')).toString("base64") }, "invalid_events_encoded"],
		[{ events_encoding: "gzip+base64", events_encoded: encode(events("bad-b")), events: events("bad-c") }, "events_and_events_encoded_both_set"],
	];
	for (const [fields, error] of cases) {
		const res = await ingest(envelope(fields));
		assert.equal(res.status, 400, error);
		assert.deepEqual(res.body, { error });
	}
	for (const wf of ["bad-a-wf", "bad-b-wf", "bad-c-wf"]) {
		const list = await fetch(`${base}/api/events?workflow=${wf}`, { headers: { cookie } });
		const stored = await list.json();
		assert.equal((stored.events ?? stored).length, 0, wf);
	}
});

test("the decoded size is capped (decompression bomb)", () => {
	const bomb = gzipSync(Buffer.from(JSON.stringify([{ id: "x", kind: "heartbeat", data: { pad: "a".repeat(2048) } }])));
	const res = decodeIngestBatch({ events_encoding: "gzip+base64", events_encoded: bomb.toString("base64") }, { maxDecodedBytes: 512 });
	assert.deepEqual(res, { ok: false, error: "events_encoded_too_large" });
});

test("a batch without events_encoding is returned as is", () => {
	const batch = { instance_id: "i", events: [] };
	assert.deepEqual(decodeIngestBatch(batch), { ok: true, batch, encoded: false });
});
