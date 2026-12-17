/**
 * Response cache for the dashboard's GET activity endpoints (`/api/stats`,
 * `/api/instances`, `/api/users`, `/api/events`, `/api/workflows`,
 * `/api/workflows/names`, `/api/workflows/:id`, `/api/targets`, `/api/targets/:id`).
 *
 * A cached body is valid while three things hold: it was computed at the
 * organization's current data version, it is younger than the TTL, and it is
 * within the LRU bounds. The data version is an in-process counter per
 * organization; the server bumps it on every write that can change those
 * responses (ingest and every non-GET request), so a dashboard that polls an
 * unchanged database costs one computation per key and version, not one per poll.
 *
 * Only 200 responses are stored. The key is organization + access scope + path
 * + normalized query, so one scope's body is never served to another.
 * Concurrent identical misses share a single computation (single-flight).
 *
 * The ETag names one cached representation: a hash of key, version and a
 * per-computation counter. A request whose If-None-Match names the entry it
 * still holds gets a 304 without running the query or serializing anything. An
 * expired or invalidated entry is never matched, so a stale ETag cannot hide
 * newer data.
 */
import { createHash } from "node:crypto";
import { bumpDataVersion as bumpSharedVersion, dataVersion as sharedDataVersion } from "./data-version.mjs";

export const ACTIVITY_CACHE_TTL_MS = 60_000;
export const ACTIVITY_CACHE_MAX_ENTRIES = 200;
export const ACTIVITY_CACHE_MAX_BYTES = 20 * 1024 * 1024;

/** Query params sorted by name, then value, so equal queries share one key. */
export function normalizeQuery(params) {
	const pairs = [...params.entries()].sort(([ak, av], [bk, bv]) => {
		if (ak !== bk) return ak < bk ? -1 : 1;
		if (av !== bv) return av < bv ? -1 : 1;
		return 0;
	});
	return new URLSearchParams(pairs).toString();
}

const weak = (tag) => tag.replace(/^W\//, "");

/** True when an If-None-Match header names `etag` (weak comparison, or `*`). */
export function etagMatches(header, etag) {
	if (!header || !etag) return false;
	const want = weak(etag);
	return header.split(",").some((token) => {
		const candidate = token.trim();
		return candidate === "*" || weak(candidate) === want;
	});
}

export function createActivityCache({
	versionOf = sharedDataVersion,
	now = () => Date.now(),
	ttlMs = ACTIVITY_CACHE_TTL_MS,
	maxEntries = ACTIVITY_CACHE_MAX_ENTRIES,
	maxBytes = ACTIVITY_CACHE_MAX_BYTES,
} = {}) {
	const entries = new Map(); // key -> entry; Map order is LRU order (oldest first)
	const inflight = new Map(); // key + version -> Promise of a computed result
	let bytes = 0;
	let sequence = 0;
	let computations = 0;

	const dataVersion = (orgId) => versionOf(orgId);

	function remove(key) {
		const entry = entries.get(key);
		if (!entry) return;
		bytes -= entry.bytes;
		entries.delete(key);
	}

	/** Moves the shared version and drops this cache's entries for the org now. */
	function bumpDataVersion(orgId) {
		bumpSharedVersion(orgId);
		for (const [key, entry] of entries) if (entry.orgId === orgId) remove(key);
	}

	function lookup(key, version) {
		const entry = entries.get(key);
		if (!entry) return null;
		if (entry.version !== version || now() >= entry.expiresAt) {
			remove(key);
			return null;
		}
		entries.delete(key);
		entries.set(key, entry); // now the most recently used
		return entry;
	}

	function store(entry) {
		remove(entry.key);
		entries.set(entry.key, entry);
		bytes += entry.bytes;
		while (entries.size > maxEntries || bytes > maxBytes) remove(entries.keys().next().value);
	}

	function etagFor(key, version, id) {
		const digest = createHash("sha256").update(`${key}\n${version}\n${id}`).digest("base64url").slice(0, 27);
		return `W/"${digest}"`;
	}

	/** Runs one computation. Only a 200 is stored, and only if the version is still current. */
	async function compute(key, orgId, version, run) {
		computations += 1;
		const { status, payload, reader } = await run();
		const body = JSON.stringify(payload);
		if (status !== 200) return { status, body, etag: null, reader };
		sequence += 1;
		const etag = etagFor(key, version, sequence);
		const size = Buffer.byteLength(body);
		if (size <= maxBytes && dataVersion(orgId) === version) {
			store({ key, orgId, version, etag, body, reader, bytes: size, expiresAt: now() + ttlMs });
		}
		return { status, body, etag, reader };
	}

	/**
	 * Answers one activity request. `run()` returns `{ status, payload }`; it is
	 * called only on a miss. The result carries `source`: "hit", "miss" or
	 * "coalesced". A `304` (status) is returned only for a held, valid entry whose
	 * ETag the request already has.
	 */
	async function serve({ orgId, scope, path, query = "", ifNoneMatch = null, run }) {
		const key = JSON.stringify([orgId, scope, path, query]);
		const version = dataVersion(orgId);
		const held = lookup(key, version);
		if (held) {
			if (etagMatches(ifNoneMatch, held.etag)) return { status: 304, body: null, etag: held.etag, reader: held.reader, source: "hit" };
			return { status: 200, body: held.body, etag: held.etag, reader: held.reader, source: "hit" };
		}
		const flightKey = `${key}\u0000${version}`;
		let source = "coalesced";
		let flight = inflight.get(flightKey);
		if (!flight) {
			source = "miss";
			flight = compute(key, orgId, version, run);
			inflight.set(flightKey, flight);
			const clear = () => {
				if (inflight.get(flightKey) === flight) inflight.delete(flightKey);
			};
			flight.then(clear, clear);
		}
		const result = await flight;
		return { ...result, source };
	}

	return {
		bumpDataVersion,
		dataVersion,
		serve,
		stats: () => ({ entries: entries.size, bytes, computations }),
	};
}
