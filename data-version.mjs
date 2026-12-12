/**
 * Per-organization data version: an in-process counter that moves on every
 * change an organization's data can have. Two things bump it:
 *  - db.mjs, for every statement that writes an organization database (each
 *    `run()` and `exec()` on its handle), so no write path can forget to;
 *  - server.mjs, for every non-GET request, before and after the request runs.
 * Response caches compare the version they stored with the current one, so a
 * cached body is never older than the last write.
 */
const versions = new Map();

export function dataVersion(orgId) {
	return versions.get(orgId) ?? 0;
}

export function bumpDataVersion(orgId) {
	versions.set(orgId, dataVersion(orgId) + 1);
}
