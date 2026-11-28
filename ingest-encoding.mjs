// Encoded ingest batches.
//
// A hub can send the events of an /ingest batch compressed and base64-encoded
// instead of as a plain `events` array:
//
//   { "instance_id": "…", …, "events_encoding": "gzip+base64", "events_encoded": "<base64 of gzip(JSON events[])>" }
//
// Why: the edge in front of the server (Render / Cloudflare WAF) inspects request
// bodies and blocks the ones that look like attacks. Conversation snapshots carry
// agent transcripts full of shell commands (`curl -s …`, `rm -rf …`), so a plain
// batch can be refused with a 403 HTML page before it ever reaches this process.
// Encoded, the body is opaque to those rules (and about 4x smaller).
//
// The server advertises the encodings it accepts in `server_capabilities`
// (`ingest_encodings`), and the hub only encodes when it sees them there, so old
// hubs and old servers keep working with plain batches.

import { gunzipSync } from "node:zlib";

/** Encodings accepted in `events_encoding`. */
export const INGEST_ENCODINGS = Object.freeze(["gzip+base64"]);

/** Upper bound for the decoded events JSON (guards against decompression bombs). */
export const MAX_DECODED_EVENTS_BYTES = 64 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Replace an encoded `events_encoded` with the decoded `events` array.
 * A batch without `events_encoding` is returned unchanged (plain batches).
 *
 * @param {Record<string, unknown>} batch parsed request body
 * @param {{ maxDecodedBytes?: number }} [options]
 * @returns {{ ok: true, batch: Record<string, unknown>, encoded: boolean } | { ok: false, error: string }}
 */
export function decodeIngestBatch(batch, options = {}) {
	if (!batch || typeof batch !== "object" || batch.events_encoding === undefined) return { ok: true, batch, encoded: false };
	const encoding = batch.events_encoding;
	if (typeof encoding !== "string" || !INGEST_ENCODINGS.includes(encoding)) return { ok: false, error: "unsupported_events_encoding" };
	if (batch.events !== undefined) return { ok: false, error: "events_and_events_encoded_both_set" };
	const encoded = batch.events_encoded;
	if (typeof encoded !== "string" || encoded === "" || !BASE64.test(encoded)) return { ok: false, error: "invalid_events_encoded" };

	let json;
	try {
		json = gunzipSync(Buffer.from(encoded, "base64"), {
			maxOutputLength: options.maxDecodedBytes ?? MAX_DECODED_EVENTS_BYTES,
		}).toString("utf8");
	} catch (err) {
		return { ok: false, error: err?.code === "ERR_BUFFER_TOO_LARGE" ? "events_encoded_too_large" : "invalid_events_encoded" };
	}
	let events;
	try {
		events = JSON.parse(json);
	} catch {
		return { ok: false, error: "invalid_events_encoded" };
	}
	if (!Array.isArray(events)) return { ok: false, error: "invalid_events_encoded" };

	const { events_encoding: _encoding, events_encoded: _encoded, ...rest } = batch;
	return { ok: true, batch: { ...rest, events }, encoded: true };
}
