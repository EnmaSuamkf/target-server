// Routing rules of the public page, as pure functions. server.mjs does the I/O; the
// rules live here so the tests can state them directly. See landing/README.md.
import path from "node:path";

/** URL prefix of the page's own files; they are read from landing/assets. */
export const LANDING_ASSET_PREFIX = "/landing/assets/";

/** The host whose public URL turns the page on when TARGET_LANDING is not set. */
export const LANDING_HOST = "targetworkflows.com";

/** Content types of the page's files. Anything else under the prefix is not served. */
const ASSET_TYPES = Object.freeze({
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".woff2": "font/woff2",
	".webp": "image/webp",
	".txt": "text/plain; charset=utf-8",
});

/**
 * Whether the public page is on. TARGET_LANDING=1 turns it on and TARGET_LANDING=0 turns
 * it off. Without the variable it is on only when the public URL has the host
 * targetworkflows.com, so somebody else's server keeps opening the sign-in page.
 * `publicUrl` is a function that returns the server's public URL.
 */
export function landingEnabled({ env, publicUrl }) {
	const flag = String(env.TARGET_LANDING ?? "").trim();
	if (flag === "1") return true;
	if (flag === "0") return false;
	try {
		return new URL(publicUrl()).hostname === LANDING_HOST;
	} catch {
		return false;
	}
}

/**
 * Whether `/` must answer the dashboard whatever the session: Google sign-in returns
 * with `auth_error`, and choosing an organization returns with `choose_org`.
 */
export function isAppEntryQuery(searchParams) {
	return searchParams.has("auth_error") || searchParams.has("choose_org");
}

/**
 * The file a request under /landing/assets/ names, or null. Only the allowlisted types
 * are served, and nothing outside `assetsDir` can be reached.
 */
export function landingAssetFile(assetsDir, urlPath) {
	if (typeof urlPath !== "string" || !urlPath.startsWith(LANDING_ASSET_PREFIX)) return null;
	let rel;
	try {
		rel = decodeURIComponent(urlPath.slice(LANDING_ASSET_PREFIX.length));
	} catch {
		return null;
	}
	if (!rel || rel.includes("\0")) return null;
	const root = path.resolve(assetsDir);
	const file = path.resolve(root, rel);
	if (!file.startsWith(root + path.sep)) return null;
	return ASSET_TYPES[path.extname(file).toLowerCase()] ? file : null;
}

/** The content type of an asset file, from its extension. */
export function landingAssetType(file) {
	return ASSET_TYPES[path.extname(file).toLowerCase()] ?? null;
}
