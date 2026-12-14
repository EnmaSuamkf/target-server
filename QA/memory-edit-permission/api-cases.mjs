#!/usr/bin/env node
/**
 * QA API cases C1–C5 for the permission `client.memory.edit`.
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 node QA/memory-edit-permission/api-cases.mjs
 *
 * Environment:
 *   QA_BASE_URL        throwaway target-server (default http://127.0.0.1:8990). Loopback only.
 *   QA_ADMIN_PASSWORD  password of admin@admin.com on that server (default qa-admin-8990).
 *
 * Prints `PASS C<n> <title>` / `FAIL C<n> <title>: <reason>` per case, then
 * `SUMMARY passed=<p> failed=<f>`, and writes api-results.json next to this file.
 * Exit code: 0 only when the five cases pass and the cleanup worked, 1 otherwise,
 * 2 when it refuses to run because of the base URL.
 *
 * Everything goes through the HTTP API: the script never opens a database. Hubs are
 * linked the way a Target hub does it (docs/device-linking-v1.md): request with an
 * Ed25519 key, approval by a signed-in human, poll, consume, signed device calls.
 *
 * QA data is deleted at the end, also after a failure, and leftovers of an earlier run
 * are deleted before starting. Two server behaviours shape that:
 *   - An account that ever owned a hub cannot be deleted: DELETE /api/auth/users/:id
 *     answers 500 (the linked_devices foreign key), even once the hub is revoked. The
 *     script then moves the account to the role `none` (no permissions), says so in a
 *     NOTE line and lists it under `leftovers` in the results.
 *   - The password of a deleted account is kept, so inviting the same email again
 *     creates an account that is already active and has no setup to complete.
 * So a second run on the same database signs in to the QA account instead of setting
 * its password again. That needs the same password each run: it is derived from the
 * admin password, and it is never printed or stored.
 */
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

// --- Configuration -------------------------------------------------------------

const BASE = resolveBase(process.env.QA_BASE_URL || "http://127.0.0.1:8990");
const RESULTS_PATH = fileURLToPath(new URL("api-results.json", import.meta.url));
const TIMEOUT_MS = 15_000;

const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = process.env.QA_ADMIN_PASSWORD || "qa-admin-8990";
const OWNER_EMAIL = "qa-memory-owner@example.com";
const OWNER_PASSWORD = createHmac("sha256", ADMIN_PASSWORD).update(OWNER_EMAIL).digest("base64url");

const EDITOR_ROLE = "QA-memory-editor";
const OWNER_ROLE = "QA-no-memory";
const ADMIN_HUB = "QA-hub-admin";
const OWNER_HUB = "QA-hub-owner";
/** Exactly the names this script creates; other QA-… data (the browser case's) is left alone. */
const QA_ROLES = [EDITOR_ROLE, OWNER_ROLE];
const QA_HUBS = [ADMIN_HUB, OWNER_HUB];

const MEMORY_ID = "client.memory.edit";
const MEMORY_PERMISSION = {
	id: MEMORY_ID,
	label: "Edit workflow memory",
	description: "Edit the workflow memory of a connected Target hub (Catalog → Memory and the MCP tool update_memory)",
};
const MEMORY_GROUP = {
	id: "client.memory",
	scope: "client",
	label: "Workflow memory",
	description: "Edit the workflow memory on a connected Target hub",
	permissions: [MEMORY_PERMISSION],
};
const CATALOG_SIZE = 61;

/** The throwaway server runs on this machine: anything else is refused, and so are the ports of the live hub, the live broker and a regular target-server. */
function resolveBase(value) {
	let url = null;
	try {
		url = new URL(value);
	} catch {
		// Reported below.
	}
	const loopback = url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (!loopback || ["8890", "8893", "8900"].includes(url.port)) {
		console.error("api-cases.mjs: refusing to run: QA_BASE_URL must be the throwaway server on this machine, such as http://127.0.0.1:8990");
		process.exit(2);
	}
	return url.origin;
}

// --- Secrets -------------------------------------------------------------------

const secrets = new Set([OWNER_PASSWORD]);
const SECRET_FIELDS = new Set(["password", "token"]);

/** Remembers a secret so that it can never reach the output. */
function secret(value) {
	if (typeof value === "string" && value) secrets.add(value);
	return value;
}

function redact(text) {
	let out = text;
	for (const value of secrets) out = out.replaceAll(value, "<redacted>");
	return out;
}

const say = (line) => console.log(redact(line.replace(/\s+/g, " ").trim()));

/** A request body as it may be shown in the results. */
function shownBody(body) {
	if (!body) return undefined;
	return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, SECRET_FIELDS.has(key) ? "<redacted>" : value]));
}

// --- HTTP ----------------------------------------------------------------------

/** One JSON request to the base URL. `auth` gets the exact body, so device calls can sign it. */
async function call(method, path, { cookie, auth, body } = {}) {
	const url = new URL(path, BASE);
	if (url.origin !== BASE) throw new Error(`refusing to call ${url.origin}`);
	const payload = body === undefined ? "" : JSON.stringify(body);
	const headers = { accept: "application/json", ...(auth ? auth(method, url.pathname, payload) : {}) };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (cookie) headers.cookie = cookie;
	let response;
	let text;
	try {
		response = await fetch(url, {
			method,
			headers,
			...(body === undefined ? {} : { body: payload }),
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		text = await response.text();
	} catch (err) {
		throw new Error(`${method} ${path} got no answer (${err?.cause?.code ?? err?.name ?? "error"})`);
	}
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		// Not JSON: the status check reports it.
	}
	return {
		request: { method, path, ...(body === undefined ? {} : { body: shownBody(body) }) },
		status: response.status,
		json,
		setCookie: response.headers.getSetCookie(),
		retryAfter: response.headers.get("retry-after"),
	};
}

/** The server's own error codes, never the rest of an unexpected body. */
function errorOf(result) {
	const codes = [result.json?.error, ...(result.json?.errors ?? []).map((item) => `${item.field}:${item.code}`)].filter(Boolean);
	if (result.retryAfter) codes.push(`retry after ${result.retryAfter}s`);
	return codes.join(", ");
}

function sessionCookie(result) {
	const pair = result.setCookie.map((item) => item.split(";")[0]).find((item) => item.startsWith("target_auth="));
	if (!pair) return null;
	secret(pair.slice("target_auth=".length));
	return pair;
}

// --- Cases ---------------------------------------------------------------------

/** What one case did: its checks and its request/response excerpts. The first failed check ends it. */
class Case {
	checks = [];
	exchanges = [];

	check(name, ok, detail) {
		this.checks.push({ name, ok: Boolean(ok), ...(detail ? { detail } : {}) });
		if (!ok) throw new Error(detail ? `${name} (${detail})` : name);
	}

	equal(name, actual, expected) {
		const ok = isDeepStrictEqual(actual, expected);
		this.check(name, ok, ok ? undefined : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}

	/** Sends a request, records the excerpt that `show` picks, and requires the status. */
	async send(method, path, { expect, show, ...options }) {
		const result = await call(method, path, options);
		const ok = result.status === expect;
		const excerpt = ok && show && result.json ? show(result.json) : { error: errorOf(result) || undefined };
		this.exchanges.push({ request: result.request, response: { status: result.status, body: excerpt } });
		this.check(`${method} ${path} answers ${expect}`, ok, ok ? undefined : `got ${result.status} ${errorOf(result)}`.trim());
		return result;
	}
}

const admin = { cookie: null, id: null, login: null };
const notes = [];
const note = (text) => {
	if (!notes.includes(text)) notes.push(text);
};

const summarizeGroup = (catalog) => catalog?.groups?.find((group) => group.id === MEMORY_GROUP.id) ?? null;
const summarizeCatalog = (catalog) => ({
	permission_ids: catalog?.groups?.flatMap((group) => group.permissions).length,
	group_ids: catalog?.groups?.map((group) => group.id),
	client_memory: summarizeGroup(catalog),
});
const summarizeRole = (role) => role && { id: role.id, name: role.name, permissions: role.permissions };
const summarizeOwner = (owner) =>
	owner && {
		id: owner.id,
		permissions: owner.permissions.length > 10 ? `${owner.permissions.length} ids` : owner.permissions,
		has_client_memory_edit: owner.permissions.includes(MEMORY_ID),
		granted_client_memory: summarizeGroup(owner.granted),
	};

async function listRoles(c, show = () => undefined) {
	return (await c.send("GET", "/api/auth/roles", { cookie: admin.cookie, expect: 200, show })).json;
}

/** Reads one role back from the list, the way the Roles screen does. */
async function readRole(c, id) {
	const pick = (json) => json.roles.find((role) => role.id === id) ?? null;
	return pick(await listRoles(c, (json) => ({ role: summarizeRole(pick(json)) })));
}

async function createRole(c, name, permissions) {
	const body = { name, permissions };
	const created = await c.send("POST", "/api/auth/roles", { cookie: admin.cookie, body, expect: 201, show: (json) => ({ role: summarizeRole(json.role) }) });
	return created.json.role;
}

async function updateRole(c, role, permissions) {
	const body = { name: role.name, permissions };
	await c.send("PATCH", `/api/auth/roles/${role.id}`, { cookie: admin.cookie, body, expect: 200, show: (json) => ({ role: summarizeRole(json.role) }) });
}

async function deleteRole(c, role) {
	await c.send("DELETE", `/api/auth/roles/${role.id}`, { cookie: admin.cookie, expect: 204 });
	c.equal(`role ${role.name} is gone`, await readRole(c, role.id), null);
}

/** Links a hub through the device-link contract; `approver` is the cookie of a human with devices.link. */
async function linkHub(c, name, approver) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const requested = await c.send("POST", "/api/device-links/requests", {
		body: {
			contract_version: "device-link/v1",
			device_name: name,
			hub_version: "0.0.0-qa",
			// A JWK's `x` is the raw 32-byte public key in base64url, as the contract asks.
			public_key: { algorithm: "ed25519", value: publicKey.export({ format: "jwk" }).x },
			requested_scopes: ["ingest:write", "sync:write"],
		},
		expect: 201,
		show: (json) => ({ request_id: json.request_id, state: json.state, expires_at: json.expires_at }),
	});
	const pollingCredential = secret(requested.json.polling_credential);
	c.equal(`${name}: the link request is pending`, requested.json.state, "pending");
	c.check(`${name}: the hub receives a polling credential`, pollingCredential);

	const path = `/api/device-links/requests/${encodeURIComponent(requested.json.request_id)}`;
	const asHub = { auth: () => ({ authorization: `Target-Link ${pollingCredential}` }), body: {} };
	const poll = async (state) => {
		const polled = await c.send("POST", `${path}/poll`, { ...asHub, expect: 200, show: (json) => ({ state: json.state }) });
		c.equal(`${name}: the hub polls ${state}`, polled.json.state, state);
	};

	await poll("pending");
	const approved = await c.send("POST", `${path}/approve`, {
		cookie: approver,
		body: {},
		expect: 200,
		show: (json) => ({ state: json.state, device: json.device }),
	});
	c.equal(`${name}: the human approves it`, approved.json.state, "approved");
	await poll("approved");
	const consumed = await c.send("POST", `${path}/consume`, { ...asHub, expect: 201, show: (json) => ({ device: json.device }) });
	const deviceSecret = secret(consumed.json.device_secret);
	c.equal(`${name}: the device is active`, consumed.json.device.status, "active");
	c.check(`${name}: the hub receives its device secret`, deviceSecret);
	return { name, id: consumed.json.device.id, secret: deviceSecret, privateKey };
}

/** The v1 device credential and its Ed25519 proof over the exact request. */
function deviceAuth(hub) {
	return (method, path, payload) => {
		const date = new Date().toISOString();
		const nonce = randomBytes(16).toString("base64url");
		const bodyHash = createHash("sha256").update(payload).digest("hex");
		const canonical = ["target-device-v1", method, path, bodyHash, date, nonce, hub.id].join("\n");
		return {
			authorization: `Target-Device v1 ${hub.id}.${hub.secret}`,
			"x-target-date": date,
			"x-target-nonce": nonce,
			"x-target-signature": sign(null, Buffer.from(canonical), hub.privateKey).toString("base64url"),
		};
	};
}

async function register(c, hub) {
	const result = await c.send("POST", "/api/sync/register", {
		auth: deviceAuth(hub),
		body: { name: hub.name, version: "0.0.0-qa" },
		expect: 201,
		show: (json) => ({ client_id: json.client_id, owner: summarizeOwner(json.owner) }),
	});
	// With linking optional, a credential the server does not accept falls back to an anonymous client.
	c.equal(`${hub.name}: registers as the linked device`, result.json.client_id, hub.id);
	return result.json.owner;
}

async function heartbeat(c, hub) {
	const result = await c.send("POST", "/api/sync/heartbeat", {
		auth: deviceAuth(hub),
		body: { status: "idle" },
		expect: 200,
		show: (json) => ({ ok: json.ok, owner: summarizeOwner(json.owner) }),
	});
	return result.json.owner;
}

function ownerHasMemory(c, when, owner, ownerId) {
	c.equal(`${when}: owner is the approver`, owner?.id, ownerId);
	c.check(`${when}: owner.permissions has ${MEMORY_ID}`, owner.permissions.includes(MEMORY_ID));
	const groups = owner.granted.groups.filter((group) => group.id === MEMORY_GROUP.id);
	c.equal(`${when}: owner.granted has the group client.memory with exactly that permission`, groups, [MEMORY_GROUP]);
}

function ownerLacksMemory(c, when, owner, ownerId) {
	c.equal(`${when}: owner is the approver`, owner?.id, ownerId);
	c.check(`${when}: owner.permissions lacks ${MEMORY_ID}`, !owner.permissions.includes(MEMORY_ID));
	c.check(`${when}: owner.granted has no client.memory group`, !owner.granted.groups.some((group) => group.id === MEMORY_GROUP.id));
}

async function revokeHub(c, hub) {
	const revoked = await c.send("POST", `/api/device-links/devices/${encodeURIComponent(hub.id)}/revoke`, {
		cookie: admin.cookie,
		body: { reason: "QA cleanup" },
		expect: 200,
		show: (json) => ({ device: { id: json.device.id, name: json.device.name, status: json.device.status } }),
	});
	c.equal(`${hub.name}: the device is revoked`, revoked.json.device.status, "revoked");
}

async function findOwner(c) {
	const pick = (json) => json.users.find((user) => user.email === OWNER_EMAIL) ?? null;
	const show = (json) => ({ user: pick(json) && { id: pick(json).id, role: pick(json).role, status: pick(json).status } });
	return pick((await c.send("GET", "/api/auth/users", { cookie: admin.cookie, expect: 200, show })).json);
}

async function setOwnerRole(c, user, roleId) {
	const show = (json) => ({ user: { id: json.user.id, role: json.user.role } });
	await c.send("PATCH", `/api/auth/users/${user.id}`, { cookie: admin.cookie, body: { role_id: roleId }, expect: 200, show });
}

/** Accounts this server refused to delete, so that the cleanup does not ask again. */
const undeletable = new Set();

/**
 * Deletes the QA account, or leaves it without permissions when the server cannot
 * delete it (see the header). Only that known 500 is tolerated.
 */
async function removeOwner(c, user) {
	const path = `/api/auth/users/${user.id}`;
	if (!undeletable.has(user.id)) {
		const result = await call("DELETE", path, { cookie: admin.cookie });
		c.exchanges.push({ request: result.request, response: { status: result.status, body: { error: errorOf(result) || undefined } } });
		if (result.status === 204) {
			c.equal(`${OWNER_EMAIL} is deleted`, await findOwner(c), null);
			return;
		}
		c.check(`DELETE ${path} answers 204, or the known 500`, result.status === 500, result.status === 500 ? undefined : `got ${result.status} ${errorOf(result)}`.trim());
		undeletable.add(user.id);
		note(`${OWNER_EMAIL} could not be deleted: the server answers 500 for an account that has owned a hub. It stays in the database with the role none.`);
	}
	await setOwnerRole(c, user, "none");
	const left = await findOwner(c);
	c.equal(`${OWNER_EMAIL} could not be deleted and is left without permissions`, [left?.role, left?.permissions], ["none", []]);
}

/** Gives the QA account the role and signs in as it; returns its id and session cookie. */
async function ownerSession(c, role) {
	let user = await findOwner(c);
	let invite = null;
	if (user) {
		await setOwnerRole(c, user, role.id);
		if (user.status === "pending") {
			invite = (await c.send("POST", `/api/auth/users/${user.id}/invite`, { cookie: admin.cookie, expect: 200 })).json.invite;
		}
	} else {
		const invited = await c.send("POST", "/api/auth/users", {
			cookie: admin.cookie,
			body: { email: OWNER_EMAIL, role_id: role.id, activation: { password: true } },
			expect: 201,
			show: (json) => ({ user: { id: json.user.id, role: json.user.role, status: json.user.status }, mail: { transport: json.mail?.transport } }),
		});
		user = invited.json.user;
		invite = invited.json.invite;
	}

	let session;
	const show = (json) => ({ user: { id: json.user.id, email: json.user.email, role: json.user.role, permissions: json.user.permissions } });
	if (user.status === "pending") {
		// Only the token is taken from the URL: the script calls nothing but the base URL.
		const token = secret(invite?.setupUrl ? new URL(invite.setupUrl).searchParams.get("token") : null);
		c.check("the invite returns a setup URL with a token", token);
		session = await c.send("POST", "/api/auth/setup", { body: { token, password: OWNER_PASSWORD }, expect: 200, show });
	} else {
		note(`${OWNER_EMAIL} already had its password from an earlier run on this database, so C5 signed in with it instead of using the setup URL.`);
		session = await c.send("POST", "/api/auth/login", { body: { email: OWNER_EMAIL, password: OWNER_PASSWORD }, expect: 200, show });
	}
	const cookie = sessionCookie(session);
	c.check(`signed in as ${OWNER_EMAIL}`, cookie);
	c.equal("the account has the permissions of its role", [...session.json.user.permissions].sort(), [...role.permissions].sort());
	return { user, cookie };
}

function checkCatalog(c, where, catalog) {
	c.check(`${where}: carries a catalog`, Array.isArray(catalog?.groups));
	const ids = catalog.groups.flatMap((group) => group.permissions.map((permission) => permission.id));
	c.equal(`${where}: ${MEMORY_ID} is listed exactly once`, ids.filter((id) => id === MEMORY_ID).length, 1);
	const index = catalog.groups.findIndex((group) => group.id === MEMORY_GROUP.id);
	c.equal(`${where}: group client.memory has the contract's texts and scope and only that permission`, catalog.groups[index], MEMORY_GROUP);
	c.equal(`${where}: client.memory comes right after client.pipelines`, catalog.groups[index - 1]?.id, "client.pipelines");
	c.equal(`${where}: the catalog has ${CATALOG_SIZE} permission ids`, [ids.length, new Set(ids).size], [CATALOG_SIZE, CATALOG_SIZE]);
	return ids;
}

const CASES = [
	{
		id: "C1",
		title: "the catalog lists client.memory.edit in its own group",
		async run(c) {
			const show = (json) => ({ catalog: summarizeCatalog(json.catalog) });
			checkCatalog(c, "GET /api/auth/roles", (await listRoles(c, show)).catalog);
			c.exchanges.push({ request: admin.login.request, response: { status: admin.login.status, body: show(admin.login.json) } });
			checkCatalog(c, "login response", admin.login.json.catalog);
			const session = await c.send("GET", "/api/auth/me", { cookie: admin.cookie, expect: 200, show });
			checkCatalog(c, "session response", session.json.catalog);
		},
	},
	{
		id: "C2",
		title: "the administrator role holds client.memory.edit and the whole catalog",
		async run(c) {
			const pick = (json) => json.roles.find((role) => role.id === "admin");
			const json = await listRoles(c, (body) => ({
				role: { id: pick(body)?.id, name: pick(body)?.name, isSystem: pick(body)?.isSystem, permissions: `${pick(body)?.permissions.length} ids` },
				catalog: { permission_ids: summarizeCatalog(body.catalog).permission_ids },
			}));
			const role = pick(json);
			c.check("the administrator role exists", role);
			c.check(`the administrator role has ${MEMORY_ID}`, role.permissions.includes(MEMORY_ID));
			const ids = json.catalog.groups.flatMap((group) => group.permissions.map((permission) => permission.id));
			c.equal("its permission count equals the catalog size", role.permissions.length, ids.length);
			c.equal("it has every catalog permission", [...role.permissions].sort(), [...ids].sort());
		},
	},
	{
		id: "C3",
		title: "a custom role can gain and lose client.memory.edit, and unknown ids are refused",
		async run(c) {
			const role = await createRole(c, EDITOR_ROLE, ["client.read", MEMORY_ID]);
			c.equal("created with both permissions", [...(await readRole(c, role.id)).permissions].sort(), [MEMORY_ID, "client.read"]);

			await updateRole(c, role, ["client.read"]);
			const before = await readRole(c, role.id);
			c.equal(`${MEMORY_ID} no longer reads back`, before.permissions, ["client.read"]);

			const refused = await c.send("PATCH", `/api/auth/roles/${role.id}`, {
				cookie: admin.cookie,
				body: { name: role.name, permissions: ["client.read", "client.memory.delete"] },
				expect: 422,
			});
			c.check("the unknown id is refused with an error code", errorOf(refused), errorOf(refused));
			c.equal("the role is unchanged after the refusal", await readRole(c, role.id), before);

			await deleteRole(c, role);
		},
	},
	{
		id: "C4",
		title: "a hub owned by the administrator receives client.memory.edit",
		async run(c) {
			const hub = await linkHub(c, ADMIN_HUB, admin.cookie);
			ownerHasMemory(c, "register", await register(c, hub), admin.id);
			ownerHasMemory(c, "heartbeat", await heartbeat(c, hub), admin.id);
			await revokeHub(c, hub);
		},
	},
	{
		id: "C5",
		title: "a hub's client.memory.edit follows its owner's role without relinking",
		async run(c) {
			const role = await createRole(c, OWNER_ROLE, ["client.read", "devices.link"]);
			const { user, cookie } = await ownerSession(c, role);
			const hub = await linkHub(c, OWNER_HUB, cookie);
			ownerLacksMemory(c, "register", await register(c, hub), user.id);
			ownerLacksMemory(c, "first heartbeat", await heartbeat(c, hub), user.id);

			await updateRole(c, role, [...role.permissions, MEMORY_ID]);
			ownerHasMemory(c, "heartbeat after the role gains it", await heartbeat(c, hub), user.id);

			await updateRole(c, role, role.permissions);
			ownerLacksMemory(c, "heartbeat after the role loses it", await heartbeat(c, hub), user.id);

			await revokeHub(c, hub);
			await removeOwner(c, user);
			await deleteRole(c, role);
		},
	},
];

// --- Cleanup -------------------------------------------------------------------

/**
 * Revokes the QA hubs, removes the QA account and deletes the QA roles, whatever run
 * left them. The order matters: a role with users cannot be deleted. One failure does
 * not stop the rest. Link requests that were never consumed expire in ten minutes.
 */
async function cleanUp() {
	const c = new Case();
	const done = [];
	const errors = [];
	const attempt = async (what, fn) => {
		try {
			await fn();
		} catch (err) {
			errors.push(`${what}: ${err.message}`);
		}
	};
	await attempt("devices", async () => {
		const { json } = await c.send("GET", "/api/device-links/devices", { cookie: admin.cookie, expect: 200 });
		for (const device of json.devices.filter((item) => QA_HUBS.includes(item.name) && item.status !== "revoked")) {
			await attempt(`device ${device.name}`, async () => {
				await revokeHub(c, device);
				done.push(`revoked device ${device.name}`);
			});
		}
	});
	await attempt(`user ${OWNER_EMAIL}`, async () => {
		const user = await findOwner(c);
		if (!user || (undeletable.has(user.id) && user.role === "none")) return;
		await removeOwner(c, user);
		done.push(undeletable.has(user.id) ? `moved user ${OWNER_EMAIL} to the role none` : `deleted user ${OWNER_EMAIL}`);
	});
	await attempt("roles", async () => {
		const { roles } = await listRoles(c);
		for (const role of roles.filter((item) => QA_ROLES.includes(item.name))) {
			await attempt(`role ${role.name}`, async () => {
				await deleteRole(c, role);
				done.push(`deleted role ${role.name}`);
			});
		}
	});
	return { done, errors };
}

// --- Run -----------------------------------------------------------------------

async function signInAsAdmin() {
	const result = await call("POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	const cookie = result.status === 200 ? sessionCookie(result) : null;
	if (!cookie || !result.json?.user) throw new Error(`could not sign in as ${ADMIN_EMAIL}: HTTP ${result.status} ${errorOf(result)}`.trim());
	// Never signed out: logging out would end every session of the account, the browser case's included.
	Object.assign(admin, { cookie, id: result.json.user.id, login: result });
}

async function runCase({ id, title, run }, setupError) {
	const c = new Case();
	const started = performance.now();
	let reason = setupError;
	if (!reason) {
		try {
			await run(c);
		} catch (err) {
			reason = err?.message || String(err);
		}
	}
	say(reason ? `FAIL ${id} ${title}: ${reason}` : `PASS ${id} ${title}`);
	return {
		id,
		title,
		result: reason ? "fail" : "pass",
		...(reason ? { reason } : {}),
		ms: Math.round(performance.now() - started),
		checks: c.checks,
		exchanges: c.exchanges,
	};
}

const startedAt = new Date().toISOString();
const cleanup = { before: null, after: null };
const cases = [];
let setupError = null;
try {
	await signInAsAdmin();
	cleanup.before = await cleanUp();
} catch (err) {
	setupError = err.message;
}
for (const item of CASES) cases.push(await runCase(item, setupError));
if (admin.cookie) cleanup.after = await cleanUp();

const passed = cases.filter((item) => item.result === "pass").length;
const failed = cases.length - passed;
const leftovers = [...undeletable].map((id) => ({ kind: "user", id, email: OWNER_EMAIL, role: "none", reason: "DELETE /api/auth/users/:id answers 500" }));
const cleanupErrors = cleanup.after?.errors ?? [];

fs.writeFileSync(
	RESULTS_PATH,
	`${redact(
		JSON.stringify(
			{
				suite: "memory-edit-permission C1-C5",
				baseUrl: BASE,
				startedAt,
				finishedAt: new Date().toISOString(),
				summary: { planned: CASES.length, passed, failed },
				cases,
				cleanup,
				leftovers,
				notes,
			},
			null,
			2,
		),
	)}\n`,
);
for (const text of notes) say(`NOTE ${text}`);
for (const text of cleanup.before?.errors ?? []) say(`NOTE leftover of an earlier run not removed: ${text}`);
for (const text of cleanupErrors) say(`CLEANUP FAILED ${text}`);
say(`SUMMARY passed=${passed} failed=${failed}`);
process.exitCode = failed === 0 && cleanupErrors.length === 0 ? 0 : 1;
