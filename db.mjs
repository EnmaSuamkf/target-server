/**
 * Storage for the Target report server (node:sqlite, zero external deps — same
 * approach as the Target hub itself).
 *
 * Two tables:
 *  - `instances`: one row per reporting Target instance (identity + version +
 *    first/last seen), upserted on every batch.
 *  - `events`: one row per activity event. `id` is the event's own uuid and the
 *    PRIMARY KEY, so `INSERT OR IGNORE` gives us idempotent ingest for free — a
 *    re-sent batch (same ids) inserts nothing new but is still acknowledged, per
 *    the contract in docs/report-server.es.html §7.4.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TEMPLATE_BUNDLE_SCHEMA_VERSION, validateCommand } from "./blueprint.mjs";
import { stepCostDeltas } from "./estimates.mjs";
import { bumpDataVersion } from "./data-version.mjs";
import { parsePipeline, sourceHash } from "./pipeline-yaml.mjs";
import { priceSession, sumCosts } from "./pricing.mjs";
import { decryptSecret, encryptSecret, maskSecret, SecretsError, secretsAvailable } from "./secrets.mjs";
import { isUnknownStepKind, standaloneSettings, standaloneSettingsFromWire, standaloneSettingsToWire, unknownStepKindMessage } from "./standalone.mjs";
import {
	DEFAULT_ORG_ID,
	adoptJwtSecretFromOrgHandle,
	authenticateControlLinkRequest,
	consumeControlLinkRequest,
	deleteTokenDirectory,
	deleteTokenDirectoryForSubject,
	deleteUserDirectoryMembership,
	ensureDefaultOrganization,
	expireControlLinkRequest,
	expireDueControlLinkRequests,
	getControlLinkRequest,
	getControlLinkRequestByIdempotencyKey,
	getIdentityByEmail,
	getJwtSecret as readControlJwtSecret,
	getMembership,
	getOrganization,
	getSuperuserByEmail,
	getUserDirectoryByEmail,
	insertControlLinkRequest,
	isMultiOrg,
	listMembershipsByEmail,
	listOrganizations,
	openControlDb,
	registerJwtSecretAdopter,
	updateControlLinkRequestDecision,
	upsertDeviceDirectory,
	upsertIdentity,
	upsertTokenDirectory,
	upsertUserDirectory,
} from "./control-plane.mjs";

export { DEFAULT_ORG_ID, isMultiOrg };
export const DEFAULT_ADMIN_EMAIL = "admin@admin.com";
export const DEFAULT_ADMIN_PASSWORD = "password-target-server";
const MAX_OPEN_ORG_DBS = 64;
const directorySynced = new Set();

/** Per-request (and boot) organization: `{ orgId, dbPath }`. `open()` never falls back when this is empty. */
const orgContext = new AsyncLocalStorage();
/** Set by `open(path)` / boot so node:test callbacks still see the implicit default org after ALS is reset. */
let processDefaultOrg = null;
/** LRU registry of open org SQLite handles, newest at the end. */
const orgDbs = new Map();
/** Resolved paths of deleted organizations' DB files. Opening one would re-create an empty DB. */
const retiredOrgDbPaths = new Set();

function orgDbError(code, message) {
	const err = new Error(message);
	err.code = code;
	return err;
}

/** Refuse any further open of `dbPath` (org deleted; files are being archived). */
export function retireOrgDbPath(dbPath) {
	retiredOrgDbPaths.add(resolvePath(dbPath));
}

/** Allow `dbPath` again, e.g. a new org reusing a deleted org's slug. */
export function unretireOrgDbPath(dbPath) {
	retiredOrgDbPaths.delete(resolvePath(dbPath));
}

export function isOrgDbPathRetired(dbPath) {
	return retiredOrgDbPaths.has(resolvePath(dbPath));
}

/**
 * Presentation groups for the closed RBAC catalogue. Session/UI code should
 * read `getPermissionCatalog()` rather than inventing a second vocabulary.
 */
export const PERMISSION_GROUPS = Object.freeze([
	{ id: "server.activity", scope: "server", label: "Activity", description: "View reporting data on this dashboard server" },
	{ id: "server.users", scope: "server", label: "Users", description: "View and manage dashboard accounts and roles" },
	{ id: "server.devices", scope: "server", label: "Devices", description: "Approve and manage linked Target hubs" },
	{ id: "server.templates", scope: "server", label: "Templates", description: "Manage workflow templates stored on this dashboard server" },
	{ id: "server.tcp", scope: "server", label: "TCP tools", description: "Manage TCP packs stored on this dashboard server" },
	{ id: "server.rci", scope: "server", label: "RCI", description: "Manage RCI resource sets stored on this dashboard server" },
	{ id: "server.pricing", scope: "server", label: "Pricing", description: "Manage the token price table used to cost workflow usage" },
	{ id: "server.telemetry", scope: "server", label: "Telemetry", description: "Configure OpenTelemetry (OTLP) export of workflow traces and metrics" },
	{ id: "client.remote", scope: "client", label: "Clients", description: "View connected Target hubs and their client state" },
	{ id: "client.workflows", scope: "client", label: "Workflows", description: "Create, edit and run workflows on a connected Target hub" },
	{ id: "client.templates", scope: "client", label: "Templates", description: "Manage templates on a connected Target hub" },
	{ id: "client.tcp", scope: "client", label: "TCP tools", description: "Manage TCP tools on a connected Target hub" },
	{ id: "client.rci", scope: "client", label: "RCI", description: "Manage RCI resource sets on a connected Target hub" },
	{ id: "client.pipelines", scope: "client", label: "Pipelines", description: "Manage pipelines on a connected Target hub" },
	{ id: "client.memory", scope: "client", label: "Workflow memory", description: "Edit the workflow memory on a connected Target hub" },
	{ id: "client.targets", scope: "client", label: "Targets", description: "Manage Targets on a connected Target hub" },
]);

/**
 * The complete RBAC vocabulary. This is the single application catalogue:
 * checks and role writes must use these IDs rather than client-supplied
 * capability strings. Every entry carries a server|client scope and a group.
 */
export const PERMISSION_CATALOG = Object.freeze([
	{ id: "activity.read", label: "View all activity", description: "View Activity and reporting data from every hub", scope: "server", group: "server.activity" },
	{ id: "activity.read.own", label: "View own activity", description: "View Activity and reporting data from your own linked hubs", scope: "server", group: "server.activity" },
	{ id: "users.read", label: "View users", description: "View users, roles and invitations", scope: "server", group: "server.users" },
	{ id: "users.manage", label: "Manage users and roles", description: "Manage users, roles and invitations", scope: "server", group: "server.users" },
	{ id: "devices.link", label: "Approve or deny device-link requests", description: "Approve or deny device-link requests", scope: "server", group: "server.devices" },
	{ id: "devices.manage", label: "Manage linked devices", description: "List, rotate and revoke linked devices", scope: "server", group: "server.devices" },
	{ id: "templates.read", label: "View templates", description: "View workflow templates stored on this server", scope: "server", group: "server.templates" },
	{ id: "templates.create", label: "Create templates", description: "Create workflow templates stored on this server", scope: "server", group: "server.templates" },
	{ id: "templates.edit", label: "Edit templates", description: "Edit workflow templates stored on this server", scope: "server", group: "server.templates" },
	{ id: "templates.delete", label: "Delete templates", description: "Delete workflow templates stored on this server", scope: "server", group: "server.templates" },
	{ id: "templates.import", label: "Import templates", description: "Import workflow templates stored on this server", scope: "server", group: "server.templates" },
	{ id: "templates.export", label: "Export templates", description: "Export workflow templates stored on this server", scope: "server", group: "server.templates" },
	{ id: "tcp-tools.read", label: "View TCP tools", description: "View TCP packs stored on this server", scope: "server", group: "server.tcp" },
	{ id: "tcp-tools.create", label: "Create TCP tools", description: "Create TCP packs stored on this server", scope: "server", group: "server.tcp" },
	{ id: "tcp-tools.edit", label: "Edit TCP tools", description: "Edit TCP packs stored on this server", scope: "server", group: "server.tcp" },
	{ id: "tcp-tools.delete", label: "Delete TCP tools", description: "Delete TCP packs stored on this server", scope: "server", group: "server.tcp" },
	{ id: "tcp-tools.import", label: "Import TCP tools", description: "Import TCP packs stored on this server", scope: "server", group: "server.tcp" },
	{ id: "tcp-tools.export", label: "Export TCP tools", description: "Export TCP packs stored on this server", scope: "server", group: "server.tcp" },
	{ id: "rci.read", label: "View RCI resources", description: "View RCI resource sets stored on this server", scope: "server", group: "server.rci" },
	{ id: "rci.create", label: "Create RCI resources", description: "Create RCI resource sets stored on this server", scope: "server", group: "server.rci" },
	{ id: "rci.edit", label: "Edit RCI resources", description: "Edit RCI resource sets stored on this server", scope: "server", group: "server.rci" },
	{ id: "rci.delete", label: "Delete RCI resources", description: "Delete RCI resource sets stored on this server", scope: "server", group: "server.rci" },
	{ id: "rci.import", label: "Import RCI resources", description: "Import RCI resource sets stored on this server", scope: "server", group: "server.rci" },
	{ id: "rci.export", label: "Export RCI resources", description: "Export RCI resource sets stored on this server", scope: "server", group: "server.rci" },
	{ id: "pricing.read", label: "View pricing", description: "View the token price table and cost estimates", scope: "server", group: "server.pricing" },
	{ id: "pricing.edit", label: "Edit pricing", description: "Add, change and delete token price rules", scope: "server", group: "server.pricing" },
	{ id: "pricing.import", label: "Import pricing", description: "Import a token price table", scope: "server", group: "server.pricing" },
	{ id: "pricing.export", label: "Export pricing", description: "Export the token price table", scope: "server", group: "server.pricing" },
	{ id: "telemetry.read", label: "View telemetry export", description: "View the OpenTelemetry export settings and status (header values stay masked)", scope: "server", group: "server.telemetry" },
	{ id: "telemetry.write", label: "Manage telemetry export", description: "Configure, test and delete the OpenTelemetry export destination and its credentials", scope: "server", group: "server.telemetry" },
	{ id: "client.read", label: "View clients", description: "View connected clients and their state", scope: "client", group: "client.remote" },
	{ id: "client.workflows.create", label: "Create workflows", description: "Create client workflows", scope: "client", group: "client.workflows" },
	{ id: "client.workflows.steps.add", label: "Add workflow steps", description: "Add steps to client workflows", scope: "client", group: "client.workflows" },
	{ id: "client.workflows.steps.edit", label: "Edit workflow steps", description: "Edit steps on client workflows", scope: "client", group: "client.workflows" },
	{ id: "client.workflows.manage", label: "Manage client workflows", description: "Delete client workflows, set conversation context and choose run selection", scope: "client", group: "client.workflows" },
	{ id: "client.workflows.execute", label: "Execute client workflows", description: "Start, pause, resume and restart client workflows", scope: "client", group: "client.workflows" },
	{ id: "client.templates.create", label: "Create templates", description: "Create client workflow templates", scope: "client", group: "client.templates" },
	{ id: "client.templates.edit", label: "Edit templates", description: "Edit client workflow templates", scope: "client", group: "client.templates" },
	{ id: "client.templates.delete", label: "Delete templates", description: "Delete client workflow templates", scope: "client", group: "client.templates" },
	{ id: "client.templates.import", label: "Import templates", description: "Import client workflow templates", scope: "client", group: "client.templates" },
	{ id: "client.templates.export", label: "Export templates", description: "Export client workflow templates", scope: "client", group: "client.templates" },
	{ id: "client.templates.sync", label: "Sync templates", description: "Pull server catalog templates onto a linked hub", scope: "client", group: "client.templates" },
	{ id: "client.tcp-tools.create", label: "Create TCP tools", description: "Create client TCP tools", scope: "client", group: "client.tcp" },
	{ id: "client.tcp-tools.edit", label: "Edit TCP tools", description: "Edit client TCP tools", scope: "client", group: "client.tcp" },
	{ id: "client.tcp-tools.delete", label: "Delete TCP tools", description: "Delete client TCP tools", scope: "client", group: "client.tcp" },
	{ id: "client.tcp-tools.import", label: "Import TCP tools", description: "Import client TCP tools", scope: "client", group: "client.tcp" },
	{ id: "client.tcp-tools.export", label: "Export TCP tools", description: "Export client TCP tools", scope: "client", group: "client.tcp" },
	{ id: "client.tcp-tools.sync", label: "Sync TCP tools", description: "Pull server catalog TCP tools onto a linked hub", scope: "client", group: "client.tcp" },
	{ id: "client.rci.create", label: "Create RCI resources", description: "Create client RCI resources", scope: "client", group: "client.rci" },
	{ id: "client.rci.edit", label: "Edit RCI resources", description: "Edit client RCI resources", scope: "client", group: "client.rci" },
	{ id: "client.rci.delete", label: "Delete RCI resources", description: "Delete client RCI resources", scope: "client", group: "client.rci" },
	{ id: "client.rci.import", label: "Import RCI resources", description: "Import client RCI resources", scope: "client", group: "client.rci" },
	{ id: "client.rci.export", label: "Export RCI resources", description: "Export client RCI resources", scope: "client", group: "client.rci" },
	{ id: "client.rci.sync", label: "Sync RCI resources", description: "Pull server catalog RCI resources onto a linked hub", scope: "client", group: "client.rci" },
	{ id: "client.pipelines.create", label: "Create pipelines", description: "Create client pipelines (YAML job definitions a hub runs as command steps)", scope: "client", group: "client.pipelines" },
	{ id: "client.pipelines.edit", label: "Edit pipelines", description: "Edit client pipelines", scope: "client", group: "client.pipelines" },
	{ id: "client.pipelines.delete", label: "Delete pipelines", description: "Delete client pipelines", scope: "client", group: "client.pipelines" },
	{ id: "client.pipelines.import", label: "Import pipelines", description: "Import client pipelines", scope: "client", group: "client.pipelines" },
	{ id: "client.pipelines.export", label: "Export pipelines", description: "Export client pipelines", scope: "client", group: "client.pipelines" },
	{ id: "client.pipelines.sync", label: "Sync pipelines", description: "Pull server catalog pipelines onto a linked hub", scope: "client", group: "client.pipelines" },
	{ id: "client.memory.edit", label: "Edit workflow memory", description: "Edit the workflow memory of a connected Target hub (Catalog → Memory and the MCP tool update_memory)", scope: "client", group: "client.memory" },
	{ id: "client.targets.manage", label: "Manage Targets", description: "Create and edit Targets, their milestones and workflow links on a connected Target hub, and pause or resume their planner", scope: "client", group: "client.targets" },
]);
export const PERMISSIONS = Object.freeze(PERMISSION_CATALOG.map(({ id }) => id));
export const ADMIN_ROLE_ID = "admin";
/** System role with zero permissions. Orphaned/empty assignments land here instead of admin. */
export const NONE_ROLE_ID = "none";
const PERMISSION_SET = new Set(PERMISSIONS);

/** Retired resource-level IDs expanded into per-action children on open. */
const LEGACY_RESOURCE_PERMISSIONS = Object.freeze({
	"remote.templates.manage": [
		"client.templates.create",
		"client.templates.edit",
		"client.templates.delete",
		"client.templates.import",
		"client.templates.export",
	],
	"remote.tcp-tools.manage": [
		"client.tcp-tools.create",
		"client.tcp-tools.edit",
		"client.tcp-tools.delete",
		"client.tcp-tools.import",
		"client.tcp-tools.export",
	],
	"remote.rci.manage": [
		"client.rci.create",
		"client.rci.edit",
		"client.rci.delete",
		"client.rci.import",
		"client.rci.export",
	],
});
/** Pre-rename client IDs (`remote.*`) remapped one-to-one to `client.*` on open. */
const RENAMED_CLIENT_PERMISSIONS = Object.freeze(
	Object.fromEntries(
		PERMISSION_CATALOG.filter(({ scope }) => scope === "client").map(({ id }) => [
			id.replace(/^client\./, "remote."),
			id,
		]),
	),
);
const REMOVED_PERMISSIONS = Object.freeze([
	...Object.keys(LEGACY_RESOURCE_PERMISSIONS),
	...Object.keys(RENAMED_CLIENT_PERMISSIONS),
]);
const WORKFLOW_MANAGE_GRANTS = Object.freeze([
	"client.workflows.create",
	"client.workflows.steps.add",
	"client.workflows.steps.edit",
]);

const PERMISSION_CATALOG_VIEW = Object.freeze({
	groups: Object.freeze(
		PERMISSION_GROUPS.map((group) =>
			Object.freeze({
				id: group.id,
				scope: group.scope,
				label: group.label,
				description: group.description,
				permissions: Object.freeze(
					PERMISSION_CATALOG.filter((entry) => entry.group === group.id).map((entry) =>
						Object.freeze({
							id: entry.id,
							label: entry.label,
							description: entry.description,
						}),
					),
				),
			}),
		),
	),
});

/** Closed catalogue grouped by scope for session and UI rendering. */
export function getPermissionCatalog() {
	return PERMISSION_CATALOG_VIEW;
}

function permissionCheckValues() {
	return PERMISSIONS.map((permission) => `'${permission}'`).join(", ");
}

export function expandStoredPermission(permission) {
	if (Object.hasOwn(LEGACY_RESOURCE_PERMISSIONS, permission)) return LEGACY_RESOURCE_PERMISSIONS[permission];
	if (Object.hasOwn(RENAMED_CLIENT_PERMISSIONS, permission)) return [RENAMED_CLIENT_PERMISSIONS[permission]];
	return PERMISSION_SET.has(permission) ? [permission] : [];
}

export const DEVICE_SCOPES = Object.freeze(["ingest:write", "sync:write"]);
const DEVICE_SCOPE_SET = new Set(DEVICE_SCOPES);

export function defaultOrgDbPath() {
	return process.env.TARGET_SERVER_DB ?? "./target-server.db";
}

export function currentOrgId() {
	return orgContext.getStore()?.orgId ?? processDefaultOrg?.orgId ?? null;
}

/**
 * The current organization as `{id, name}` for display and export. Read-only;
 * the name falls back to the id when the control lookup fails or the name is empty.
 */
export function currentOrganization() {
	const id = currentOrgId();
	let name = null;
	try {
		name = getOrganization(id)?.name ?? null;
	} catch {
		// control database unreadable: use the id
	}
	return { id, name: typeof name === "string" && name.trim() !== "" ? name : id };
}

/**
 * Run `fn` with `orgId` as the current organization. Nested `open()` calls use that org's DB.
 * Path comes from the control-plane organizations table (default org falls back to TARGET_SERVER_DB).
 */
export function runWithOrg(orgId, fn, opts = {}) {
	const listed = getOrganization(orgId);
	const dbPath = opts.dbPath ?? listed?.dbPath ?? (orgId === DEFAULT_ORG_ID ? defaultOrgDbPath() : null);
	if (!dbPath) throw orgDbError("unknown_organization", `unknown_organization: ${orgId}`);
	return orgContext.run({ orgId, dbPath }, fn);
}

/** Close a cached org handle so leftover files can be deleted and retried. */
export function closeOrgDb(orgId) {
	const entry = orgDbs.get(orgId);
	if (entry) {
		try {
			entry.handle.close();
		} catch {
			// already closed
		}
		orgDbs.delete(orgId);
	}
	directorySynced.delete(orgId);
}

export function closeOrgDbByPath(dbPath) {
	for (const [orgId, entry] of [...orgDbs]) {
		if (entry.dbPath === dbPath) closeOrgDb(orgId);
	}
}

function enterDefaultOrg(dbPath) {
	processDefaultOrg = { orgId: DEFAULT_ORG_ID, dbPath };
	orgContext.enterWith(processDefaultOrg);
}

function adoptJwtSecretFromDefaultOrgFile() {
	const cached = orgDbs.get(DEFAULT_ORG_ID);
	if (cached) {
		adoptJwtSecretFromOrgHandle(cached.handle);
		return;
	}
	let peek;
	try {
		peek = new DatabaseSync(defaultOrgDbPath(), { readOnly: true });
	} catch {
		return;
	}
	try {
		adoptJwtSecretFromOrgHandle(peek);
	} finally {
		peek.close();
	}
}

function evictLruOrgDb(keepOrgId) {
	while (orgDbs.size >= MAX_OPEN_ORG_DBS) {
		let evicted = false;
		for (const [orgId, entry] of orgDbs) {
			if (orgId === keepOrgId) continue;
			try {
				entry.handle.close();
			} catch {
				// already closed
			}
			orgDbs.delete(orgId);
			evicted = true;
			break;
		}
		if (!evicted) break;
	}
}

function touchOrgDb(orgId, entry) {
	orgDbs.delete(orgId);
	orgDbs.set(orgId, entry);
}

/**
 * Every write to an organization database bumps that organization's data version
 * (data-version.mjs), whichever code path made it. Reads are untouched: only
 * statements run with run() and DDL/transactions run with exec() can change data.
 * The bump runs in a finally, so a write that throws part-way still counts.
 */
function trackOrgWrites(handle, orgId) {
	const prepare = handle.prepare.bind(handle);
	const exec = handle.exec.bind(handle);
	handle.exec = (sql) => {
		// A PRAGMA (a WAL checkpoint, for one) changes no data; every other statement might.
		if (/^\s*PRAGMA\b/i.test(sql)) return exec(sql);
		try {
			return exec(sql);
		} finally {
			bumpDataVersion(orgId);
		}
	};
	handle.prepare = (sql) => {
		const statement = prepare(sql);
		const run = statement.run.bind(statement);
		statement.run = (...args) => {
			try {
				return run(...args);
			} finally {
				bumpDataVersion(orgId);
			}
		};
		return statement;
	};
	return handle;
}

function getOrOpenOrgDb(orgId, dbPath) {
	if (isOrgDbPathRetired(dbPath)) {
		closeOrgDb(orgId);
		throw orgDbError("org_deleted", `org_deleted: ${orgId}`);
	}
	const existing = orgDbs.get(orgId);
	if (existing) {
		touchOrgDb(orgId, existing);
		return existing.handle;
	}
	evictLruOrgDb(orgId);
	if (orgId === DEFAULT_ORG_ID) ensureDefaultOrganization({ dbPath });
	const handle = trackOrgWrites(openOrgFile(dbPath), orgId);
	orgDbs.set(orgId, { handle, dbPath });
	return handle;
}

/**
 * Returns the SQLite handle for the current org context.
 * Throws `org_context_missing` when none is set — never silently opens a default DB.
 * Test/boot helper: `open(path)` at top level enters the implicit "default" org for that file.
 */
/** The read-only handle a dashboard reader thread is serving a read with; see withReadHandle. */
let readHandleOverride = null;

/**
 * A read-only connection for the dashboard reader thread: no migrations, no org
 * context, no directory sync. A busy timeout lets a read wait out a checkpoint.
 * WAL lets it read while the main thread writes.
 */
export function openReadOnlyDb(dbPath) {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	db.exec("PRAGMA busy_timeout = 5000;");
	return db;
}

/**
 * Runs `fn` (a synchronous read) with `handle` as what every open() returns, so the
 * read functions run unchanged against a read-only connection.
 */
export function withReadHandle(handle, fn) {
	const previous = readHandleOverride;
	readHandleOverride = handle;
	try {
		return fn();
	} finally {
		readHandleOverride = previous;
	}
}

/** The database file of the current organization, for handing to a reader thread. */
export function currentOrgDbPath() {
	const ctx = orgContext.getStore() ?? processDefaultOrg;
	if (!ctx) throw orgDbError("org_context_missing", "org_context_missing: a dashboard read needs an organization context");
	return ctx.dbPath;
}

export function open(dbPath) {
	if (readHandleOverride) return readHandleOverride;
	let ctx = orgContext.getStore() ?? processDefaultOrg;
	if (!ctx) {
		if (arguments.length === 0) {
			throw new Error("org_context_missing: open() requires an organization context");
		}
		enterDefaultOrg(dbPath);
		ctx = processDefaultOrg;
	}
	const handle = getOrOpenOrgDb(ctx.orgId, ctx.dbPath);
	if (ctx.orgId === DEFAULT_ORG_ID) ensureDefaultOrganization({ dbPath: ctx.dbPath });
	if (!directorySynced.has(ctx.orgId)) {
		directorySynced.add(ctx.orgId);
		syncCurrentOrgDirectory();
	}
	return handle;
}

function openOrgFile(dbPath) {
	const db = new DatabaseSync(dbPath);
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec(`
		CREATE TABLE IF NOT EXISTS instances (
			instance_id   TEXT PRIMARY KEY,
			display_name  TEXT,
			version       TEXT,
			first_seen_at TEXT NOT NULL,
			last_seen_at  TEXT NOT NULL,
			events_count  INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS events (
			id           TEXT PRIMARY KEY,
			instance_id  TEXT NOT NULL,
			kind         TEXT NOT NULL,
			workflow_id  TEXT,
			session_id   TEXT,
			version      TEXT,
			created_at   TEXT,
			received_at  TEXT NOT NULL,
			data         TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);
		CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind);
		CREATE INDEX IF NOT EXISTS idx_events_instance ON events(instance_id);
		CREATE INDEX IF NOT EXISTS idx_events_workflow ON events(workflow_id);
		CREATE TABLE IF NOT EXISTS auth_users (
			id             TEXT PRIMARY KEY,
			email          TEXT NOT NULL UNIQUE,
			password_hash  TEXT,
			role           TEXT NOT NULL DEFAULT 'admin',
			token_version  INTEGER NOT NULL DEFAULT 1,
			created_at     TEXT NOT NULL,
			created_by     TEXT,
			invited_at     TEXT,
			activated_at   TEXT,
			last_login_at  TEXT
		);
		CREATE TABLE IF NOT EXISTS auth_resets (
			token_hash  TEXT PRIMARY KEY,
			user_id     TEXT NOT NULL,
			kind        TEXT NOT NULL DEFAULT 'reset',
			created_at  TEXT NOT NULL,
			expires_at  TEXT NOT NULL,
			used_at     TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_resets_user ON auth_resets(user_id);
		CREATE TABLE IF NOT EXISTS auth_meta (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			jwt_secret TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS clients (
			id                 TEXT PRIMARY KEY,
			name               TEXT,
			token_hash         TEXT NOT NULL,
			status             TEXT NOT NULL DEFAULT 'active',
			capabilities_json  TEXT,
			last_seen_at       TEXT,
			created_at         TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS remote_workflows (
			id                   TEXT PRIMARY KEY,
			client_id            TEXT NOT NULL,
			name                 TEXT,
			status               TEXT,
			local_id             TEXT,
			conversation_context TEXT,
			sandbox              TEXT NOT NULL DEFAULT 'docker',
			created_at           TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS remote_workflow_steps (
			id                     TEXT PRIMARY KEY,
			remote_id              TEXT NOT NULL,
			step_key               TEXT NOT NULL,
			order_index            INTEGER NOT NULL,
			description            TEXT NOT NULL,
			acceptance_criteria    TEXT,
			manual_review          INTEGER NOT NULL DEFAULT 0,
			use_subagent           INTEGER NOT NULL DEFAULT 1,
			max_retries            INTEGER NOT NULL DEFAULT 0,
			retry_interval_seconds INTEGER NOT NULL DEFAULT 0,
			status                 TEXT NOT NULL DEFAULT 'pending',
			on_client              INTEGER NOT NULL DEFAULT 0,
			UNIQUE(remote_id, step_key)
		);
		CREATE INDEX IF NOT EXISTS idx_remote_workflow_steps_remote ON remote_workflow_steps(remote_id);
		CREATE TABLE IF NOT EXISTS commands (
			id            TEXT PRIMARY KEY,
			client_id     TEXT NOT NULL,
			remote_id     TEXT,
			type          TEXT NOT NULL,
			payload_json  TEXT NOT NULL,
			sequence      INTEGER NOT NULL,
			status        TEXT NOT NULL DEFAULT 'pending',
			created_at    TEXT NOT NULL,
			acked_at      TEXT
		);
		CREATE TABLE IF NOT EXISTS sync_events (
			id            TEXT PRIMARY KEY,
			client_id     TEXT NOT NULL,
			remote_id     TEXT,
			type          TEXT NOT NULL,
			payload_json  TEXT NOT NULL,
			received_at   TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS remote_resources (
			client_id     TEXT NOT NULL,
			domain        TEXT NOT NULL CHECK (domain IN ('templates', 'tcp_tools', 'resource_sets', 'pipelines')),
			resource_id   TEXT NOT NULL,
			name          TEXT NOT NULL,
			resource_json TEXT NOT NULL,
			revision      INTEGER NOT NULL DEFAULT 1,
			updated_at    TEXT NOT NULL,
			PRIMARY KEY (client_id, domain, resource_id)
		);
		CREATE INDEX IF NOT EXISTS idx_commands_client_status ON commands(client_id, status);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_commands_remote_sequence ON commands(remote_id, sequence);
		CREATE INDEX IF NOT EXISTS idx_remote_workflows_client ON remote_workflows(client_id);
		CREATE INDEX IF NOT EXISTS idx_remote_workflows_local ON remote_workflows(local_id);
		CREATE INDEX IF NOT EXISTS idx_sync_events_client ON sync_events(client_id, received_at);
		CREATE INDEX IF NOT EXISTS idx_remote_resources_client_domain ON remote_resources(client_id, domain);
	`);
	migrateSyncSchema(db);
	migrateAuthSchema(db);
	migrateRbacSchema(db);
	migrateDeviceLinkSchema(db);
	migrateCatalogSchema(db);
	ensureRemoteResourceDomains(db);
	migratePricingSchema(db);
	migrateOtelSchema(db);
	ensureDashboardIndexes(db);
	adoptJwtSecretFromOrgHandle(db);
	seedAuth(db);
	return db;
}

/**
 * Indexes the dashboard's read queries need on a large events table. Each is
 * CREATE INDEX IF NOT EXISTS, so a boot on an already-indexed database changes
 * nothing; `PRAGMA optimize` runs only in a boot that created one. The partial
 * expression indexes must be written with the same expression the queries use
 * (`json_extract(data, '$.agent')`), or SQLite will not pick them.
 * (workflow_id, received_at) is not repeated here: idx_events_workflow_received,
 * created by migrateDeviceLinkSchema, already covers it.
 *
 * idx_events_target holds only the Target events, so building it (and every other
 * insert) never parses the JSON of the rest of the table. Its condition is an OR of
 * equalities because SQLite can prove that from a plain `kind = 'target.…'` in a
 * query; with `kind IN (…)` it would not pick the index.
 */
const DASHBOARD_INDEXES = Object.freeze([
	[
		"idx_events_agent",
		"CREATE INDEX IF NOT EXISTS idx_events_agent ON events(json_extract(data, '$.agent')) WHERE json_extract(data, '$.agent') IS NOT NULL",
	],
	[
		"idx_events_sandbox",
		"CREATE INDEX IF NOT EXISTS idx_events_sandbox ON events(json_extract(data, '$.sandbox')) WHERE json_extract(data, '$.sandbox') IS NOT NULL",
	],
	["idx_events_workflow_kind_received", "CREATE INDEX IF NOT EXISTS idx_events_workflow_kind_received ON events(workflow_id, kind, received_at)"],
	// The workflow's agent and its recovery agent (contract S1, S4): the naming rows that carry the key, by
	// workflow and kind, newest first. The conditions are the ones the agent reads repeat (see NEWEST_NAMING).
	[
		"idx_events_agent_naming",
		`CREATE INDEX IF NOT EXISTS idx_events_agent_naming ON events(workflow_id, kind, COALESCE(created_at, received_at))
		 WHERE json_extract(data, '$.agent') IS NOT NULL`,
	],
	// A standalone step's runner (see workflowsOfAgentSql): only the standalone rows that name one.
	[
		"idx_events_standalone_runner",
		`CREATE INDEX IF NOT EXISTS idx_events_standalone_runner ON events(json_extract(data, '$.runner'))
		 WHERE json_extract(data, '$.standalone') IS 1 AND json_extract(data, '$.runner') IS NOT NULL`,
	],
	[
		"idx_events_recovery_naming",
		`CREATE INDEX IF NOT EXISTS idx_events_recovery_naming ON events(workflow_id, kind, COALESCE(created_at, received_at))
		 WHERE json_type(data, '$.recovery_agent') IS NOT NULL`,
	],
	[
		"idx_events_target",
		`CREATE INDEX IF NOT EXISTS idx_events_target ON events(kind, json_extract(data, '$.target_id'))
		 WHERE kind = 'target.snapshot' OR kind = 'target.log' OR kind = 'target.removed'`,
	],
]);

function ensureDashboardIndexes(database) {
	const present = new Set(
		database
			.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'")
			.all()
			.map((r) => r.name),
	);
	const missing = DASHBOARD_INDEXES.filter(([name]) => !present.has(name));
	if (missing.length === 0) return;
	for (const [, sql] of missing) database.exec(sql);
	database.exec("PRAGMA optimize");
}

/** Additive migrations for existing target-server.db files. */
function migrateSyncSchema(database) {
	const addColumn = (table, name, ddl) => {
		try {
			database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
		} catch {
			// Column already exists.
		}
	};
	addColumn("remote_workflows", "conversation_context", "TEXT");
	addColumn("remote_workflows", "sandbox", "TEXT NOT NULL DEFAULT 'docker'");
	addColumn("remote_workflows", "agent", "TEXT");
	// The template a workflow was created from; see estimates.mjs for why.
	addColumn("remote_workflows", "template_id", "TEXT");
	addColumn("remote_workflows", "tcp_selections", "TEXT NOT NULL DEFAULT '[]'");
	addColumn("remote_workflows", "resource_selections", "TEXT NOT NULL DEFAULT '[]'");
	addColumn("remote_workflow_steps", "on_client", "INTEGER NOT NULL DEFAULT 0");
	addColumn("remote_workflow_steps", "run_selected", "INTEGER NOT NULL DEFAULT 1");
	// Failure recovery (the hub's docs/failure-recovery.md): the per-step toggle
	// and its budget, with the hub's step defaults (off, 1) for rows from before.
	addColumn("remote_workflow_steps", "recover_on_failure", "INTEGER NOT NULL DEFAULT 0");
	addColumn("remote_workflow_steps", "max_recoveries", "INTEGER NOT NULL DEFAULT 1");
	// Standalone steps (standalone.mjs): the step's kind and, for a standalone one,
	// its four settings (null = inherited). Rows from before are agent steps.
	addColumn("remote_workflow_steps", "kind", "TEXT NOT NULL DEFAULT 'task'");
	addColumn("remote_workflow_steps", "standalone_runner", "TEXT");
	addColumn("remote_workflow_steps", "standalone_model", "TEXT");
	addColumn("remote_workflow_steps", "standalone_permission_mode", "TEXT");
	addColumn("remote_workflow_steps", "standalone_sandbox", "TEXT");
	// The effort (efforts.mjs) of a standalone step, and the recovery effort a
	// server-created workflow was created with. Rows from before have none (null).
	addColumn("remote_workflow_steps", "standalone_effort", "TEXT");
	addColumn("remote_workflows", "recovery_effort", "TEXT");
	// The recovery model a server-created workflow was created with (null = none sent).
	addColumn("remote_workflows", "recovery_model", "TEXT");
	// Scheduled series (D21). created_by DEFAULT 'server': every pre-existing
	// remote workflow was created by an operator on this server; only instances
	// a hub clones when a series fires are 'hub'.
	addColumn("remote_workflows", "series_id", "TEXT");
	addColumn("remote_workflows", "scheduled_for", "TEXT");
	addColumn("remote_workflows", "schedule_state", "TEXT");
	addColumn("remote_workflows", "next_run_at", "TEXT");
	addColumn("remote_workflows", "archived_at", "TEXT");
	addColumn("remote_workflows", "created_by", "TEXT NOT NULL DEFAULT 'server'");
	database.exec(`
		CREATE INDEX IF NOT EXISTS idx_remote_workflows_series ON remote_workflows(series_id);
		CREATE TABLE IF NOT EXISTS remote_schedule_series (
			id                TEXT PRIMARY KEY,
			client_id         TEXT NOT NULL,
			name              TEXT NOT NULL,
			spec_json         TEXT NOT NULL,
			timezone          TEXT NOT NULL,
			include_previous  INTEGER NOT NULL DEFAULT 1,
			state             TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'cancelled', 'broken')),
			created_by        TEXT,
			created_at        TEXT NOT NULL,
			updated_at        TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_remote_schedule_series_client ON remote_schedule_series(client_id);
		CREATE TABLE IF NOT EXISTS remote_schedule_notices (
			id                TEXT PRIMARY KEY,
			client_id         TEXT NOT NULL,
			series_id         TEXT NOT NULL,
			remote_id         TEXT,
			kind              TEXT NOT NULL CHECK (kind IN ('missed', 'skipped')),
			reason            TEXT,
			occurrences_json  TEXT NOT NULL DEFAULT '[]',
			created_at        TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_remote_schedule_notices_series ON remote_schedule_notices(series_id, created_at);
	`);
	database.exec(`
		CREATE TABLE IF NOT EXISTS remote_resources (
			client_id     TEXT NOT NULL,
			domain        TEXT NOT NULL CHECK (domain IN ('templates', 'tcp_tools', 'resource_sets', 'pipelines')),
			resource_id   TEXT NOT NULL,
			name          TEXT NOT NULL,
			resource_json TEXT NOT NULL,
			revision      INTEGER NOT NULL DEFAULT 1,
			updated_at    TEXT NOT NULL,
			PRIMARY KEY (client_id, domain, resource_id)
		);
		CREATE INDEX IF NOT EXISTS idx_remote_resources_client_domain ON remote_resources(client_id, domain);
		CREATE TABLE IF NOT EXISTS remote_workflow_steps (
			id                     TEXT PRIMARY KEY,
			remote_id              TEXT NOT NULL,
			step_key               TEXT NOT NULL,
			order_index            INTEGER NOT NULL,
			description            TEXT NOT NULL,
			acceptance_criteria    TEXT,
			manual_review          INTEGER NOT NULL DEFAULT 0,
			use_subagent           INTEGER NOT NULL DEFAULT 1,
			max_retries            INTEGER NOT NULL DEFAULT 0,
			retry_interval_seconds INTEGER NOT NULL DEFAULT 0,
			status                 TEXT NOT NULL DEFAULT 'pending',
			on_client              INTEGER NOT NULL DEFAULT 0,
			UNIQUE(remote_id, step_key)
		);
		CREATE INDEX IF NOT EXISTS idx_remote_workflow_steps_remote ON remote_workflow_steps(remote_id);
	`);
}

/** Additive server-owned catalog: templates, TCP packs, and RCI resource sets. */
function migrateCatalogSchema(database) {
	database.exec(`
		CREATE TABLE IF NOT EXISTS templates (
			id          TEXT PRIMARY KEY,
			name        TEXT NOT NULL,
			tags        TEXT NOT NULL DEFAULT '[]',
			payload     TEXT NOT NULL DEFAULT '{}',
			created_at  TEXT NOT NULL,
			updated_at  TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS tcps (
			id          TEXT PRIMARY KEY,
			name        TEXT NOT NULL,
			tags        TEXT NOT NULL DEFAULT '[]',
			payload     TEXT NOT NULL DEFAULT '{}',
			created_at  TEXT NOT NULL,
			updated_at  TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS resource_sets (
			id          TEXT PRIMARY KEY,
			name        TEXT NOT NULL,
			tags        TEXT NOT NULL DEFAULT '[]',
			payload     TEXT NOT NULL DEFAULT '{}',
			created_at  TEXT NOT NULL,
			updated_at  TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS pipelines (
			id           TEXT PRIMARY KEY,
			name         TEXT NOT NULL,
			tags         TEXT NOT NULL DEFAULT '[]',
			source       TEXT NOT NULL,
			source_hash  TEXT NOT NULL,
			created_at   TEXT NOT NULL,
			updated_at   TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS catalog_sync_roles (
			domain      TEXT NOT NULL CHECK (domain IN ('templates', 'tcps', 'resource_sets', 'pipelines')),
			resource_id TEXT NOT NULL,
			role_id     TEXT NOT NULL,
			PRIMARY KEY (domain, resource_id, role_id)
		);
		CREATE INDEX IF NOT EXISTS idx_catalog_sync_roles_role
			ON catalog_sync_roles(role_id);
	`);
	// A database created before `pipelines` existed still has the old CHECK on
	// catalog_sync_roles; CREATE TABLE IF NOT EXISTS does not touch it.
	ensureCheckedDomains(database, {
		table: "catalog_sync_roles",
		domains: ["templates", "tcps", "resource_sets", "pipelines"],
		createSql: (name) => `
			CREATE TABLE ${name} (
				domain      TEXT NOT NULL CHECK (domain IN (${CATALOG_SYNC_ROLE_DOMAINS_SQL})),
				resource_id TEXT NOT NULL,
				role_id     TEXT NOT NULL,
				PRIMARY KEY (domain, resource_id, role_id)
			)`,
		columns: ["domain", "resource_id", "role_id"],
		indexes: [
			"CREATE INDEX IF NOT EXISTS idx_catalog_sync_roles_role ON catalog_sync_roles(role_id)",
		],
	});
}

const CATALOG_SYNC_ROLE_DOMAINS_SQL = "'templates', 'tcps', 'resource_sets', 'pipelines'";
const REMOTE_RESOURCE_DOMAINS_SQL = "'templates', 'tcp_tools', 'resource_sets', 'pipelines'";

/**
 * Rebuilds a table whose CHECK on `domain` does not yet list `pipelines`.
 * SQLite cannot alter a CHECK in place, so: create the new table, copy every
 * row, drop the old table, rename, recreate the indexes. All inside one
 * transaction, so a failure leaves the old table untouched. It runs only when
 * the stored CREATE statement lacks `'pipelines'`, so once applied (or on a
 * fresh database) a second call does nothing.
 */
function ensureCheckedDomains(database, { table, domains, createSql, columns, indexes }) {
	const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
	if (!row) return false;
	const sql = row.sql ?? "";
	if (domains.every((domain) => sql.includes(`'${domain}'`))) return false;
	const next = `${table}__next`;
	const cols = columns.join(", ");
	database.exec("BEGIN IMMEDIATE");
	try {
		database.exec(`DROP TABLE IF EXISTS ${next}`);
		database.exec(`${createSql(next)};`);
		database.exec(`INSERT INTO ${next} (${cols}) SELECT ${cols} FROM ${table};`);
		database.exec(`DROP TABLE ${table};`);
		database.exec(`ALTER TABLE ${next} RENAME TO ${table};`);
		for (const indexSql of indexes) database.exec(`${indexSql};`);
		database.exec("COMMIT");
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
	return true;
}

/** remote_resources: the mirror of hub-published resources, one table for every domain. */
function ensureRemoteResourceDomains(database) {
	return ensureCheckedDomains(database, {
		table: "remote_resources",
		domains: ["templates", "tcp_tools", "resource_sets", "pipelines"],
		createSql: (name) => `
			CREATE TABLE ${name} (
				client_id     TEXT NOT NULL,
				domain        TEXT NOT NULL CHECK (domain IN (${REMOTE_RESOURCE_DOMAINS_SQL})),
				resource_id   TEXT NOT NULL,
				name          TEXT NOT NULL,
				resource_json TEXT NOT NULL,
				revision      INTEGER NOT NULL DEFAULT 1,
				updated_at    TEXT NOT NULL,
				PRIMARY KEY (client_id, domain, resource_id)
			)`,
		columns: ["client_id", "domain", "resource_id", "name", "resource_json", "revision", "updated_at"],
		indexes: [
			"CREATE INDEX IF NOT EXISTS idx_remote_resources_client_domain ON remote_resources(client_id, domain)",
		],
	});
}

/**
 * Additive per-organization price table. Cost is computed at read time from
 * these rules (see pricing.mjs) and never stored on events, so editing a rule
 * reprices history. `'*'` means "any" for agent and model; `effective_from` ''
 * means "always".
 */
function migratePricingSchema(database) {
	database.exec(`
		CREATE TABLE IF NOT EXISTS pricing_rules (
			id                    INTEGER PRIMARY KEY AUTOINCREMENT,
			agent                 TEXT NOT NULL DEFAULT '*',
			model                 TEXT NOT NULL DEFAULT '*',
			input_per_mtok        REAL NOT NULL,
			output_per_mtok       REAL NOT NULL,
			cache_read_per_mtok   REAL,
			cache_write_per_mtok  REAL,
			effective_from        TEXT NOT NULL DEFAULT '',
			created_at            TEXT NOT NULL,
			updated_at            TEXT NOT NULL,
			UNIQUE (agent, model, effective_from)
		);
	`);
}

/**
 * Additive per-organization OpenTelemetry export storage: one config row
 * (`id = 1`), the outbox of events still to export, and the cumulative
 * tokens/cost already exported per session (the base for metric deltas).
 */
function migrateOtelSchema(database) {
	database.exec(`
		CREATE TABLE IF NOT EXISTS otel_exports (
			id             INTEGER PRIMARY KEY CHECK (id = 1),
			enabled        INTEGER NOT NULL DEFAULT 0,
			endpoint       TEXT NOT NULL DEFAULT '',
			headers_enc    TEXT NOT NULL DEFAULT '{}',
			signals        TEXT NOT NULL DEFAULT 'traces,metrics',
			send_content   INTEGER NOT NULL DEFAULT 0,
			metrics_temporality TEXT NOT NULL DEFAULT 'delta',
			langfuse_attrs INTEGER NOT NULL DEFAULT 0,
			enabled_at     TEXT,
			last_ok_at     TEXT,
			last_error     TEXT,
			updated_at     TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS otel_outbox (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			event_id        TEXT NOT NULL UNIQUE,
			kind            TEXT NOT NULL,
			status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'dead')),
			attempts        INTEGER NOT NULL DEFAULT 0,
			next_attempt_at TEXT NOT NULL,
			created_at      TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_otel_outbox_due ON otel_outbox(status, next_attempt_at);
		CREATE TABLE IF NOT EXISTS otel_export_state (
			workflow_id          TEXT NOT NULL,
			session_id           TEXT NOT NULL DEFAULT '',
			last_input_tokens    INTEGER NOT NULL DEFAULT 0,
			last_output_tokens   INTEGER NOT NULL DEFAULT 0,
			last_cache_read      INTEGER NOT NULL DEFAULT 0,
			last_cache_creation  INTEGER NOT NULL DEFAULT 0,
			last_cost_usd        REAL NOT NULL DEFAULT 0,
			updated_at           TEXT NOT NULL,
			PRIMARY KEY (workflow_id, session_id)
		);
		-- Running totals per metric series, only used (and written) in cumulative mode.
		CREATE TABLE IF NOT EXISTS otel_metric_series (
			series_key          TEXT PRIMARY KEY,
			name                TEXT NOT NULL,
			kind                TEXT NOT NULL CHECK (kind IN ('sum', 'histogram')),
			attributes_json     TEXT NOT NULL,
			value               REAL NOT NULL DEFAULT 0,
			count               INTEGER NOT NULL DEFAULT 0,
			sum                 REAL NOT NULL DEFAULT 0,
			min                 REAL,
			max                 REAL,
			buckets_json        TEXT,
			start_time_unix_nano TEXT NOT NULL,
			updated_at          TEXT NOT NULL
		);
	`);
	// CREATE TABLE IF NOT EXISTS does not alter an existing otel_exports. Existing rows read as 'delta' (what they always sent).
	try {
		database.exec("ALTER TABLE otel_exports ADD COLUMN metrics_temporality TEXT NOT NULL DEFAULT 'delta'");
	} catch {
		// Column already exists.
	}
}

function migrateAuthSchema(database) {
	const addColumn = (table, name, ddl) => {
		try {
			database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
		} catch {
			// Column already exists.
		}
	};
	addColumn("auth_users", "google_sub", "TEXT");
	database.exec(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_users_google_sub
		ON auth_users(google_sub) WHERE google_sub IS NOT NULL;
	`);
	addColumn("auth_users", "invite_allow_password", "INTEGER NOT NULL DEFAULT 1");
	addColumn("auth_users", "invite_allow_google", "INTEGER NOT NULL DEFAULT 0");
}

/** Additive RBAC migration. `auth_users.role` remains the assignment column. */
function migrateRbacSchema(database) {
	const now = new Date().toISOString();
	database.exec("BEGIN IMMEDIATE");
	try {
		database.exec(`
			CREATE TABLE IF NOT EXISTS auth_roles (
				id          TEXT PRIMARY KEY,
				name        TEXT NOT NULL UNIQUE,
				is_system   INTEGER NOT NULL DEFAULT 0,
				created_at  TEXT NOT NULL,
				updated_at  TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS auth_role_permissions (
				role_id     TEXT NOT NULL,
				permission  TEXT NOT NULL CHECK (permission IN (${permissionCheckValues()})),
				PRIMARY KEY (role_id, permission)
			);
			CREATE INDEX IF NOT EXISTS idx_auth_role_permissions_role
				ON auth_role_permissions(role_id);
			CREATE INDEX IF NOT EXISTS idx_auth_users_role ON auth_users(role);
			CREATE TABLE IF NOT EXISTS auth_role_audit (
				id              TEXT PRIMARY KEY,
				role_id         TEXT,
				action          TEXT NOT NULL,
				actor_user_id   TEXT,
				subject_user_id TEXT,
				before_json     TEXT,
				after_json      TEXT,
				created_at      TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_auth_role_audit_role
				ON auth_role_audit(role_id, created_at DESC);
		`);
		ensureRbacPermissionConstraint(database);
		migrateLegacyRbacPermissions(database);
		database
			.prepare(
				`INSERT INTO auth_roles (id, name, is_system, created_at, updated_at)
				 VALUES (?, 'Administrator', 1, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET is_system = 1`,
			)
			.run(ADMIN_ROLE_ID, now, now);
		database
			.prepare(
				`INSERT INTO auth_roles (id, name, is_system, created_at, updated_at)
				 VALUES (?, 'None', 1, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET is_system = 1`,
			)
			.run(NONE_ROLE_ID, now, now);
		const insertPermission = database.prepare(
			"INSERT OR IGNORE INTO auth_role_permissions (role_id, permission) VALUES (?, ?)",
		);
		for (const permission of PERMISSIONS) insertPermission.run(ADMIN_ROLE_ID, permission);
		database
			.prepare(
				`DELETE FROM auth_role_permissions
				 WHERE role_id = ? AND permission NOT IN (${PERMISSIONS.map(() => "?").join(",")})`,
			)
			.run(ADMIN_ROLE_ID, ...PERMISSIONS);
		database.prepare("DELETE FROM auth_role_permissions WHERE role_id = ?").run(NONE_ROLE_ID);
		// NULL/empty/orphaned assignments (including pre-RBAC empty `role`) map
		// to `none`, never to Organization Admin. Users already on `admin` stay there.
		database
			.prepare(
				`UPDATE auth_users SET role = ?
				 WHERE role IS NULL OR TRIM(role) = ''
				    OR NOT EXISTS (SELECT 1 FROM auth_roles r WHERE r.id = auth_users.role)`,
			)
			.run(NONE_ROLE_ID);
		database.exec("COMMIT");
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/**
 * SQLite cannot widen a CHECK constraint in place. Rebuild the small
 * relation whenever its allowed list does not contain every current
 * PERMISSIONS id (or still lists a retired or pre-rename `remote.*` id).
 * Existing rows are remapped before the new CHECK is applied so a naive
 * copy of `remote.*` cannot fail the insert.
 */
function ensureRbacPermissionConstraint(database) {
	const row = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_role_permissions'").get();
	const sql = row?.sql ?? "";
	const missingCurrent = PERMISSIONS.some((permission) => !sql.includes(`'${permission}'`));
	const listsRemoved = REMOVED_PERMISSIONS.some((permission) => sql.includes(`'${permission}'`));
	if (!missingCurrent && !listsRemoved) return;
	const existing = database.prepare("SELECT role_id, permission FROM auth_role_permissions").all();
	const values = permissionCheckValues();
	database.exec(`
		CREATE TABLE auth_role_permissions_next (
			role_id     TEXT NOT NULL,
			permission  TEXT NOT NULL CHECK (permission IN (${values})),
			PRIMARY KEY (role_id, permission)
		);
	`);
	const insert = database.prepare(
		"INSERT OR IGNORE INTO auth_role_permissions_next (role_id, permission) VALUES (?, ?)",
	);
	for (const { role_id, permission } of existing) {
		for (const mapped of expandStoredPermission(permission)) insert.run(role_id, mapped);
	}
	database.exec(`
		DROP TABLE auth_role_permissions;
		ALTER TABLE auth_role_permissions_next RENAME TO auth_role_permissions;
		CREATE INDEX IF NOT EXISTS idx_auth_role_permissions_role
			ON auth_role_permissions(role_id);
	`);
}

/**
 * Additive data migration: expand retired resource `*.manage` rows into the
 * five action IDs, then grant create/step abilities to roles that already
 * had workflow manage (`client.workflows.manage`, or the pre-rename
 * `remote.workflows.manage`). Safe to repeat.
 */
function migrateLegacyRbacPermissions(database) {
	const insert = database.prepare(
		"INSERT OR IGNORE INTO auth_role_permissions (role_id, permission) VALUES (?, ?)",
	);
	const remove = database.prepare(
		"DELETE FROM auth_role_permissions WHERE role_id = ? AND permission = ?",
	);
	for (const [legacy, children] of Object.entries(LEGACY_RESOURCE_PERMISSIONS)) {
		const rows = database.prepare("SELECT role_id FROM auth_role_permissions WHERE permission = ?").all(legacy);
		for (const { role_id } of rows) {
			for (const child of children) insert.run(role_id, child);
			remove.run(role_id, legacy);
		}
	}
	const workflowRoles = database
		.prepare("SELECT DISTINCT role_id FROM auth_role_permissions WHERE permission IN ('remote.workflows.manage', 'client.workflows.manage')")
		.all();
	for (const { role_id } of workflowRoles) {
		for (const child of WORKFLOW_MANAGE_GRANTS) insert.run(role_id, child);
	}
}

/** Additive schema for the device-link/v1 identity and pairing lifecycle. */
function migrateDeviceLinkSchema(database) {
	const addColumn = (table, name, ddl) => {
		try {
			database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
		} catch {
			// Existing installations already have the column.
		}
	};
	// A command's outcome as the hub acked it: its result (the quota recheck's { resumed, quota_wait })
	// or its error (e.g. no_quota_wait). Null until the ack arrives; legacy rows have none.
	addColumn("commands", "result_json", "TEXT");
	addColumn("commands", "error_json", "TEXT");
	// Attribution is additive: legacy report/sync rows retain NULL device fields.
	addColumn("instances", "device_id", "TEXT");
	addColumn("instances", "owner_user_id", "TEXT");
	addColumn("events", "device_id", "TEXT");
	addColumn("events", "owner_user_id", "TEXT");
	addColumn("clients", "device_id", "TEXT");
	addColumn("clients", "owner_user_id", "TEXT");
	addColumn("sync_events", "device_id", "TEXT");
	addColumn("sync_events", "owner_user_id", "TEXT");
	database.exec(`
		CREATE TABLE IF NOT EXISTS linked_devices (
			id                 TEXT PRIMARY KEY,
			owner_user_id      TEXT NOT NULL REFERENCES auth_users(id),
			name               TEXT NOT NULL,
			hub_version        TEXT,
			public_key         TEXT NOT NULL,
			scopes_json        TEXT NOT NULL,
			status             TEXT NOT NULL CHECK (status IN ('active', 'rotating', 'revoked')),
			credential_version INTEGER NOT NULL DEFAULT 1,
			created_at         TEXT NOT NULL,
			updated_at         TEXT NOT NULL,
			last_used_at       TEXT,
			revoked_at         TEXT,
			revoked_by_user_id TEXT REFERENCES auth_users(id),
			revocation_reason  TEXT
		);
		CREATE TABLE IF NOT EXISTS device_credentials (
			device_id    TEXT NOT NULL REFERENCES linked_devices(id),
			version      INTEGER NOT NULL,
			secret_hash  TEXT NOT NULL UNIQUE,
			issued_at    TEXT NOT NULL,
			expires_at   TEXT,
			revoked_at   TEXT,
			PRIMARY KEY (device_id, version)
		);
		CREATE TABLE IF NOT EXISTS device_link_requests (
			id                       TEXT PRIMARY KEY,
			idempotency_key          TEXT UNIQUE,
			idempotency_fingerprint  TEXT,
			device_name              TEXT NOT NULL,
			hub_version              TEXT,
			public_key               TEXT NOT NULL,
			scopes_json              TEXT NOT NULL,
			polling_credential_hash  TEXT NOT NULL UNIQUE,
			owner_user_id            TEXT REFERENCES auth_users(id),
			status                   TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
			created_at               TEXT NOT NULL,
			expires_at               TEXT NOT NULL,
			decided_at               TEXT,
			consumed_at              TEXT,
			device_id                TEXT UNIQUE REFERENCES linked_devices(id)
		);
		CREATE TABLE IF NOT EXISTS device_audit (
			id            TEXT PRIMARY KEY,
			device_id     TEXT REFERENCES linked_devices(id),
			request_id    TEXT REFERENCES device_link_requests(id),
			actor_user_id TEXT REFERENCES auth_users(id),
			action        TEXT NOT NULL,
			detail_json   TEXT,
			created_at    TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS device_request_nonces (
			device_id  TEXT NOT NULL REFERENCES linked_devices(id),
			nonce      TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			PRIMARY KEY (device_id, nonce)
		);
		CREATE INDEX IF NOT EXISTS idx_linked_devices_owner ON linked_devices(owner_user_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_linked_devices_status ON linked_devices(status, last_used_at DESC);
		CREATE INDEX IF NOT EXISTS idx_device_credentials_active ON device_credentials(device_id, revoked_at, expires_at);
		CREATE INDEX IF NOT EXISTS idx_device_link_requests_state_expiry ON device_link_requests(status, expires_at);
		CREATE INDEX IF NOT EXISTS idx_device_audit_device_created ON device_audit(device_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_device_audit_request_created ON device_audit(request_id, created_at DESC);
		CREATE INDEX IF NOT EXISTS idx_device_request_nonces_expiry ON device_request_nonces(expires_at);
		CREATE INDEX IF NOT EXISTS idx_instances_device ON instances(device_id);
		CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id, received_at);
		CREATE INDEX IF NOT EXISTS idx_events_workflow_received ON events(workflow_id, received_at);
		CREATE INDEX IF NOT EXISTS idx_clients_device ON clients(device_id);
		CREATE INDEX IF NOT EXISTS idx_sync_events_device ON sync_events(device_id, received_at);
	`);
}

function rbacError(code, message) {
	const err = new Error(message);
	err.code = code;
	return err;
}

export function isValidPermission(permission) {
	return typeof permission === "string" && PERMISSION_SET.has(permission);
}

/** Validate and canonicalize a role permission list against the closed catalogue. */
export function validateRolePermissions(permissions) {
	if (!Array.isArray(permissions)) throw rbacError("invalid_permissions", "permissions must be an array");
	const unique = [...new Set(permissions)];
	if (unique.some((permission) => !isValidPermission(permission))) {
		throw rbacError("invalid_permission", "role contains an unknown permission");
	}
	return unique.sort();
}

function roleRowToObject(row, permissions = [], userCount = 0) {
	if (!row) return null;
	return {
		id: row.id,
		name: row.name,
		isSystem: Boolean(row.is_system),
		permissions,
		userCount,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function getRolePermissions(id) {
	return open()
		.prepare("SELECT permission FROM auth_role_permissions WHERE role_id = ? ORDER BY permission")
		.all(id)
		.map((row) => row.permission);
}

export function getRoleById(id) {
	const row = open().prepare("SELECT * FROM auth_roles WHERE id = ?").get(id);
	return roleRowToObject(row, row ? getRolePermissions(id) : []);
}

/** Resolve authorization from the current DB role, never from a JWT claim. */
export function getAuthUserPermissions(userOrRoleId) {
	const roleId = typeof userOrRoleId === "string" ? userOrRoleId : userOrRoleId?.role;
	return roleId ? getRolePermissions(roleId) : [];
}

export function countAuthUsersByRole(roleId) {
	return open().prepare("SELECT COUNT(*) AS n FROM auth_users WHERE role = ?").get(roleId).n;
}

export const countUsersByRole = countAuthUsersByRole;

export function listRoles() {
	const rows = open()
		.prepare(
			`SELECT r.*, COUNT(u.id) AS user_count
			 FROM auth_roles r LEFT JOIN auth_users u ON u.role = r.id
			 GROUP BY r.id ORDER BY r.is_system DESC, r.name COLLATE NOCASE ASC`,
		)
		.all();
	return rows.map((row) => roleRowToObject(row, getRolePermissions(row.id), row.user_count));
}

function requireRole(id) {
	const role = getRoleById(id);
	if (!role) throw rbacError("role_not_found", "role does not exist");
	return role;
}

function writeRoleAudit({ roleId = null, action, actorUserId = null, subjectUserId = null, before = null, after = null }) {
	open()
		.prepare(
			`INSERT INTO auth_role_audit
			 (id, role_id, action, actor_user_id, subject_user_id, before_json, after_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			randomUUID(),
			roleId,
			action,
			actorUserId,
			subjectUserId,
			before == null ? null : JSON.stringify(before),
			after == null ? null : JSON.stringify(after),
			new Date().toISOString(),
		);
}

export function listRoleAudit({ roleId = null, limit = 100 } = {}) {
	const cappedLimit = Math.max(1, Math.min(500, limit));
	const rows = roleId
		? open()
				.prepare("SELECT * FROM auth_role_audit WHERE role_id = ? ORDER BY created_at DESC LIMIT ?")
				.all(roleId, cappedLimit)
		: open().prepare("SELECT * FROM auth_role_audit ORDER BY created_at DESC LIMIT ?").all(cappedLimit);
	return rows.map((row) => ({
		id: row.id,
		roleId: row.role_id,
		action: row.action,
		actorUserId: row.actor_user_id,
		subjectUserId: row.subject_user_id,
		before: row.before_json ? JSON.parse(row.before_json) : null,
		after: row.after_json ? JSON.parse(row.after_json) : null,
		createdAt: row.created_at,
	}));
}

export function createRole({ name, permissions, actorUserId = null }) {
	if (typeof name !== "string" || !name.trim()) throw rbacError("invalid_role_name", "role name is required");
	const normalizedName = name.trim();
	const validPermissions = validateRolePermissions(permissions);
	const id = randomUUID();
	const now = new Date().toISOString();
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		database.prepare("INSERT INTO auth_roles (id, name, is_system, created_at, updated_at) VALUES (?, ?, 0, ?, ?)").run(id, normalizedName, now, now);
		const statement = database.prepare("INSERT INTO auth_role_permissions (role_id, permission) VALUES (?, ?)");
		for (const permission of validPermissions) statement.run(id, permission);
		const role = getRoleById(id);
		writeRoleAudit({ roleId: id, action: "role.created", actorUserId, after: role });
		database.exec("COMMIT");
		return role;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

export function updateRole(id, { name, permissions, actorUserId = null }) {
	const previous = requireRole(id);
	if (previous.isSystem) throw rbacError("system_role_protected", "system roles cannot be edited");
	if (typeof name !== "string" || !name.trim()) throw rbacError("invalid_role_name", "role name is required");
	const validPermissions = validateRolePermissions(permissions);
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		database.prepare("UPDATE auth_roles SET name = ?, updated_at = ? WHERE id = ?").run(name.trim(), new Date().toISOString(), id);
		database.prepare("DELETE FROM auth_role_permissions WHERE role_id = ?").run(id);
		const statement = database.prepare("INSERT INTO auth_role_permissions (role_id, permission) VALUES (?, ?)");
		for (const permission of validPermissions) statement.run(id, permission);
		// A role's authorization is embedded in existing JWTs only indirectly:
		// invalidate every assignee so their next request must establish a fresh
		// session after a permissions change.
		database.prepare("UPDATE auth_users SET token_version = token_version + 1 WHERE role = ?").run(id);
		const role = getRoleById(id);
		writeRoleAudit({ roleId: id, action: "role.updated", actorUserId, before: previous, after: role });
		database.exec("COMMIT");
		return role;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

export function deleteRole(id, { actorUserId = null } = {}) {
	const role = requireRole(id);
	if (role.isSystem) throw rbacError("system_role_protected", "system roles cannot be deleted");
	if (countAuthUsersByRole(id) > 0) throw rbacError("role_assigned", "cannot delete a role assigned to users");
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		database.prepare("DELETE FROM auth_role_permissions WHERE role_id = ?").run(id);
		database.prepare("DELETE FROM catalog_sync_roles WHERE role_id = ?").run(id);
		database.prepare("DELETE FROM auth_roles WHERE id = ?").run(id);
		writeRoleAudit({ roleId: id, action: "role.deleted", actorUserId, before: role });
		database.exec("COMMIT");
		return true;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/** Reassign a user and invalidate their active sessions. */
export function reassignAuthUserRole({ userId, roleId, actorUserId = null }) {
	const user = getAuthUserById(userId);
	if (!user) throw rbacError("user_not_found", "user does not exist");
	const role = requireRole(roleId);
	if (user.role === ADMIN_ROLE_ID && roleId !== ADMIN_ROLE_ID && countAuthUsersByRole(ADMIN_ROLE_ID) <= 1) {
		throw rbacError("last_administrator", "cannot remove the last administrator");
	}
	if (user.role === roleId) return user;
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		database.prepare("UPDATE auth_users SET role = ?, token_version = token_version + 1 WHERE id = ?").run(roleId, userId);
		const updated = getAuthUserById(userId);
		writeRoleAudit({
			roleId,
			action: "user.role_reassigned",
			actorUserId,
			subjectUserId: userId,
			before: { roleId: user.role },
			after: { roleId: role.id },
		});
		database.exec("COMMIT");
		return updated;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/** Invite activation flags stored on `auth_users` (for resend / mail / copy link). */
export function getAuthUserInviteMethods(user) {
	if (!user) {
		return { allowPassword: false, allowGoogle: false };
	}
	return {
		allowPassword: Boolean(user.inviteAllowPassword),
		allowGoogle: Boolean(user.inviteAllowGoogle),
	};
}

function rowToAuthUser(r) {
	if (!r) return null;
	return {
		id: r.id,
		email: r.email,
		passwordHash: r.password_hash,
		googleSub: r.google_sub ?? null,
		role: r.role,
		tokenVersion: r.token_version,
		createdAt: r.created_at,
		createdBy: r.created_by,
		invitedAt: r.invited_at,
		activatedAt: r.activated_at,
		lastLoginAt: r.last_login_at,
		inviteAllowPassword: r.invite_allow_password !== 0,
		inviteAllowGoogle: r.invite_allow_google !== 0,
	};
}

function hashPasswordSync(plain) {
	const salt = randomBytes(16);
	const hash = scryptSync(plain, salt, 64, { N: 16384, r: 8, p: 1 });
	return `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
}

/** Origin for emailed setup/reset links (never from the Host header). */
export function publicUrl(opts = {}) {
	const host = opts.host ?? process.env.HOST ?? "127.0.0.1";
	const port = opts.port ?? process.env.PORT ?? "8900";
	const explicit = (process.env.TARGET_PUBLIC_URL ?? "").replace(/\/$/, "");
	const render = (process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/$/, "");
	// Custom domain: a non-onrender TARGET_PUBLIC_URL is authoritative.
	if (explicit && !explicit.includes(".onrender.com")) return explicit;
	// On Render, RENDER_EXTERNAL_URL matches the live service hostname.
	if (render) return render;
	if (explicit) return explicit;
	return `http://${host}:${port}`.replace(/\/$/, "");
}

function publishedDeployUrl() {
	return publicUrl();
}

export function isPublishedRenderDeploy() {
	const url = publishedDeployUrl();
	return url === "https://target-server-okjn.onrender.com";
}

function resolveSeedPassword() {
	const raw = process.env.TARGET_SEED_ADMIN_PASSWORD;
	if (raw === undefined) return DEFAULT_ADMIN_PASSWORD;
	const trimmed = raw.trim();
	return trimmed || DEFAULT_ADMIN_PASSWORD;
}

function seedAuth(database) {
	const count = database.prepare("SELECT COUNT(*) AS n FROM auth_users").get().n;
	if (count > 0) return;
	const orgId = currentOrgId() ?? DEFAULT_ORG_ID;
	if (orgId !== DEFAULT_ORG_ID) return;
	const existingDir = getMembership(DEFAULT_ADMIN_EMAIL, orgId) ?? getUserDirectoryByEmail(DEFAULT_ADMIN_EMAIL);
	if (existingDir && existingDir.orgId !== orgId) return;
	const seedPassword = resolveSeedPassword();
	const now = new Date().toISOString();
	const id = randomUUID();
	const hash = hashPasswordSync(seedPassword);
	database.prepare(
		`INSERT INTO auth_users (id, email, password_hash, role, token_version, created_at, activated_at)
		 VALUES (?, ?, ?, 'admin', 1, ?, ?)`,
	).run(id, DEFAULT_ADMIN_EMAIL, hash, now, now);
	upsertUserDirectory({ email: DEFAULT_ADMIN_EMAIL, orgId, userId: id });
	upsertIdentity({ email: DEFAULT_ADMIN_EMAIL, passwordHash: hash });
	if (seedPassword === DEFAULT_ADMIN_PASSWORD) {
		console.warn("[target-server] WARNING: default admin credentials active (admin@admin.com / password-target-server)");
	} else {
		console.warn("[target-server] WARNING: seeded admin@admin.com with TARGET_SEED_ADMIN_PASSWORD");
	}
}

registerJwtSecretAdopter(adoptJwtSecretFromDefaultOrgFile);

export function getJwtSecret() {
	return readControlJwtSecret();
}

function directoryOrgReady(orgId) {
	return Boolean(orgId && getOrganization(orgId));
}

function syncCurrentOrgDirectory() {
	const orgId = currentOrgId();
	if (!directoryOrgReady(orgId)) return;
	for (const user of listAuthUsers()) {
		try {
			upsertUserDirectory({ email: user.email, orgId, userId: user.id });
			upsertIdentity({
				email: user.email,
				...(user.passwordHash ? { passwordHash: user.passwordHash } : {}),
				...(user.googleSub ? { googleSub: user.googleSub } : {}),
			});
		} catch (err) {
			if (err.code !== "email_taken") throw err;
		}
	}
	for (const device of listLinkedDevices({ includeArchived: true })) {
		upsertDeviceDirectory({ deviceId: device.id, orgId });
	}
	const tokens = open()
		.prepare("SELECT token_hash, user_id, kind, expires_at FROM auth_resets WHERE used_at IS NULL")
		.all();
	for (const token of tokens) {
		upsertTokenDirectory({
			tokenHash: token.token_hash,
			orgId,
			subjectId: token.user_id,
			kind: token.kind,
			expiresAt: token.expires_at,
		});
	}
}

/** Idempotent default-org row plus directory backfill for users/devices/tokens already in the org DB. */
export function backfillDefaultOrganization() {
	ensureDefaultOrganization({ dbPath: defaultOrgDbPath() });
	runWithOrg(DEFAULT_ORG_ID, () => {
		open();
		syncCurrentOrgDirectory();
	});
}

/** Open and migrate every org DB listed in the control plane. Throws naming the org on failure. */
export function migrateAllOrgDatabases() {
	ensureDefaultOrganization({ dbPath: defaultOrgDbPath() });
	for (const org of listOrganizations()) {
		try {
			runWithOrg(org.id, () => {
				open();
			});
		} catch (err) {
			throw new Error(`failed to migrate organization ${org.slug} (${org.id}): ${err.message}`, { cause: err });
		}
	}
}

export function getAuthUserById(id) {
	return rowToAuthUser(open().prepare("SELECT * FROM auth_users WHERE id = ?").get(id));
}

export function getAuthUserByEmail(email) {
	return rowToAuthUser(open().prepare("SELECT * FROM auth_users WHERE email = ?").get(email));
}

/** Fill control-plane identity hashes from the first membership that already has credentials. */
export function ensureIdentityCredentials(email) {
	const normalized = String(email ?? "").trim().toLowerCase();
	if (!normalized) return null;
	let ident = getIdentityByEmail(normalized);
	if (ident?.passwordHash || ident?.googleSub) return ident;
	for (const m of listMembershipsByEmail(normalized)) {
		const user = runWithOrg(m.orgId, () => getAuthUserByEmail(normalized));
		if (user?.passwordHash || user?.googleSub) {
			upsertIdentity({
				email: normalized,
				...(user.passwordHash ? { passwordHash: user.passwordHash } : {}),
				...(user.googleSub ? { googleSub: user.googleSub } : {}),
			});
			break;
		}
	}
	return getIdentityByEmail(normalized);
}

export function getAuthUserByGoogleSub(googleSub) {
	return rowToAuthUser(open().prepare("SELECT * FROM auth_users WHERE google_sub = ?").get(googleSub));
}

export function activateAuthUserWithGoogle(id, googleSub) {
	const now = new Date().toISOString();
	open()
		.prepare(
			`UPDATE auth_users
			 SET google_sub = ?, activated_at = COALESCE(activated_at, ?)
			 WHERE id = ?`,
		)
		.run(googleSub, now, id);
	const user = getAuthUserById(id);
	if (user) {
		upsertIdentity({ email: user.email, googleSub });
		replicateIdentityCredentials(user.email);
	}
	return user;
}

export function listAuthUsers() {
	return open()
		.prepare("SELECT * FROM auth_users ORDER BY created_at ASC")
		.all()
		.map(rowToAuthUser);
}

export function countAuthUsers() {
	return open().prepare("SELECT COUNT(*) AS n FROM auth_users").get().n;
}

export function getFirstAdminUser() {
	const r = open()
		.prepare("SELECT * FROM auth_users WHERE role = ? ORDER BY created_at ASC LIMIT 1")
		.get(ADMIN_ROLE_ID);
	return r ? rowToAuthUser(r) : null;
}

export function createAuthUser({
	email,
	createdBy = null,
	roleId = ADMIN_ROLE_ID,
	inviteAllowPassword = true,
	inviteAllowGoogle = false,
}) {
	if (!inviteAllowPassword && !inviteAllowGoogle) {
		throw new Error("createAuthUser: at least one invite activation method required");
	}
	requireRole(roleId);
	const orgId = currentOrgId();
	if (getSuperuserByEmail(email)) throw rbacError("email_taken", "email is already in use");
	if (getMembership(email, orgId) && getAuthUserByEmail(email)) {
		throw rbacError("email_taken", "email is already in use");
	}
	const local = getAuthUserByEmail(email);
	if (local) {
		if (directoryOrgReady(orgId)) upsertUserDirectory({ email, orgId, userId: local.id });
		throw rbacError("email_taken", "email is already in use");
	}
	const identity = getIdentityByEmail(email);
	const now = new Date().toISOString();
	const id = randomUUID();
	const copyHash = identity?.passwordHash ?? null;
	const copyGoogle = identity?.googleSub ?? null;
	const activated = copyHash || copyGoogle ? now : null;
	try {
		open()
			.prepare(
				`INSERT INTO auth_users (
					id, email, password_hash, google_sub, role, token_version, created_at, created_by, invited_at,
					activated_at, invite_allow_password, invite_allow_google
				) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				email,
				copyHash,
				copyGoogle,
				roleId,
				now,
				createdBy,
				now,
				activated,
				inviteAllowPassword ? 1 : 0,
				inviteAllowGoogle ? 1 : 0,
			);
	} catch (err) {
		if (/UNIQUE/.test(String(err.message))) {
			const existing = getAuthUserByEmail(email);
			if (existing && directoryOrgReady(orgId)) upsertUserDirectory({ email, orgId, userId: existing.id });
			throw rbacError("email_taken", "email is already in use");
		}
		throw err;
	}
	if (directoryOrgReady(orgId)) upsertUserDirectory({ email, orgId, userId: id });
	upsertIdentity({ email, ...(copyHash ? { passwordHash: copyHash } : {}), ...(copyGoogle ? { googleSub: copyGoogle } : {}) });
	return getAuthUserById(id);
}

export function deleteAuthUser(id) {
	const user = getAuthUserById(id);
	if (!user) return false;
	if (user.role === ADMIN_ROLE_ID && countAuthUsersByRole(ADMIN_ROLE_ID) <= 1) {
		throw rbacError("last_administrator", "cannot delete the last administrator");
	}
	const orgId = currentOrgId();
	open().prepare("DELETE FROM auth_resets WHERE user_id = ?").run(id);
	open().prepare("DELETE FROM auth_users WHERE id = ?").run(id);
	deleteUserDirectoryMembership({ email: user.email, orgId });
	if (orgId) {
		deleteTokenDirectoryForSubject(orgId, id, "invite");
		deleteTokenDirectoryForSubject(orgId, id, "reset");
	}
	return true;
}

export function bumpTokenVersion(id) {
	open().prepare("UPDATE auth_users SET token_version = token_version + 1 WHERE id = ?").run(id);
	return getAuthUserById(id);
}

export function setUserPassword(id, passwordHash) {
	const now = new Date().toISOString();
	open()
		.prepare("UPDATE auth_users SET password_hash = ?, activated_at = COALESCE(activated_at, ?) WHERE id = ?")
		.run(passwordHash, now, id);
	const user = getAuthUserById(id);
	if (user) {
		upsertIdentity({ email: user.email, passwordHash });
		deleteTokenDirectoryForSubject(null, user.email, "select_org");
		replicateIdentityCredentials(user.email);
	}
	return user;
}

export function replicateIdentityCredentials(email) {
	const ident = getIdentityByEmail(email);
	if (!ident) return;
	const now = new Date().toISOString();
	for (const m of listMembershipsByEmail(email)) {
		runWithOrg(m.orgId, () => {
			const u = getAuthUserByEmail(email);
			if (!u) return;
			open()
				.prepare(
					`UPDATE auth_users SET password_hash = ?, google_sub = ?,
					 activated_at = CASE WHEN ? IS NOT NULL OR ? IS NOT NULL THEN COALESCE(activated_at, ?) ELSE activated_at END
					 WHERE id = ?`,
				)
				.run(ident.passwordHash, ident.googleSub, ident.passwordHash, ident.googleSub, now, u.id);
		});
	}
}

export function recordLogin(id) {
	const now = new Date().toISOString();
	open().prepare("UPDATE auth_users SET last_login_at = ? WHERE id = ?").run(now, id);
	return getAuthUserById(id);
}

export function touchInvitedAt(id) {
	const now = new Date().toISOString();
	open().prepare("UPDATE auth_users SET invited_at = ? WHERE id = ?").run(now, id);
}

export function invalidateResetTokens(userId, kind) {
	const orgId = currentOrgId();
	if (orgId) deleteTokenDirectoryForSubject(orgId, userId, kind);
	open().prepare("DELETE FROM auth_resets WHERE user_id = ? AND kind = ? AND used_at IS NULL").run(userId, kind);
}

export function insertResetToken({ tokenHash, userId, kind, expiresAt }) {
	const now = new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO auth_resets (token_hash, user_id, kind, created_at, expires_at)
			 VALUES (?, ?, ?, ?, ?)`,
		)
		.run(tokenHash, userId, kind, now, expiresAt);
	const orgId = currentOrgId();
	if (directoryOrgReady(orgId)) upsertTokenDirectory({ tokenHash, orgId, subjectId: userId, kind, expiresAt });
}

export function findResetToken(tokenHash) {
	const r = open().prepare("SELECT * FROM auth_resets WHERE token_hash = ?").get(tokenHash);
	if (!r) return null;
	return {
		tokenHash: r.token_hash,
		userId: r.user_id,
		kind: r.kind,
		createdAt: r.created_at,
		expiresAt: r.expires_at,
		usedAt: r.used_at,
	};
}

export function consumeResetToken(tokenHash) {
	const now = new Date().toISOString();
	const info = open().prepare("UPDATE auth_resets SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now, tokenHash);
	if (info.changes > 0) deleteTokenDirectory(tokenHash);
	return info.changes > 0;
}

export function sweepExpiredResets() {
	const now = new Date().toISOString();
	open().prepare("DELETE FROM auth_resets WHERE expires_at < ? OR used_at IS NOT NULL").run(now);
}

// --- Linked device identity (docs/device-linking-v1.md) --------------------

function deviceError(code, message) {
	const err = new Error(message);
	err.code = code;
	return err;
}

function normalizeDeviceScopes(scopes) {
	if (!Array.isArray(scopes) || scopes.length === 0) throw deviceError("invalid_device_scopes", "at least one device scope is required");
	const normalized = [...new Set(scopes)].sort();
	if (normalized.some((scope) => !DEVICE_SCOPE_SET.has(scope))) {
		throw deviceError("invalid_device_scopes", "unknown device scope");
	}
	return normalized;
}

function parseDeviceScopes(json) {
	try {
		const scopes = JSON.parse(json);
		return Array.isArray(scopes) ? scopes : [];
	} catch {
		return [];
	}
}

/** A linked identity is not automatically a currently reachable hub. */
export const DEVICE_ONLINE_TTL_MS = Number.parseInt(
	process.env.TARGET_DEVICE_ONLINE_TTL_MS ?? process.env.TARGET_SYNC_CLIENT_ONLINE_TTL_MS ?? "30000",
	10,
);

export function deviceOperationalStatus(row, nowMs = Date.now(), ttlMs = DEVICE_ONLINE_TTL_MS) {
	if (row.status === "revoked") return "revoked";
	const seen = Date.parse(row.last_used_at ?? "");
	return Number.isFinite(seen) && nowMs - seen <= ttlMs ? "online" : "offline";
}

/** Safe public representation: deliberately excludes public-key material and every credential hash. */
function rowToLinkedDevice(row, nowMs = Date.now()) {
	if (!row) return null;
	return {
		id: row.id,
		ownerUserId: row.owner_user_id,
		name: row.name,
		hubVersion: row.hub_version,
		scopes: parseDeviceScopes(row.scopes_json),
		status: row.status,
		operationalStatus: deviceOperationalStatus(row, nowMs),
		credentialVersion: row.credential_version,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		lastUsedAt: row.last_used_at,
		revokedAt: row.revoked_at,
		revokedByUserId: row.revoked_by_user_id,
		revocationReason: row.revocation_reason,
	};
}

function rowToLinkRequest(row) {
	if (!row) return null;
	return {
		id: row.id,
		deviceName: row.device_name,
		hubVersion: row.hub_version,
		scopes: parseDeviceScopes(row.scopes_json),
		ownerUserId: row.owner_user_id,
		status: row.status,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		decidedAt: row.decided_at,
		consumedAt: row.consumed_at,
		deviceId: row.device_id,
	};
}

function writeDeviceAudit({ deviceId = null, requestId = null, actorUserId = null, action, detail = null, createdAt = null }) {
	open()
		.prepare(
			`INSERT INTO device_audit
			 (id, device_id, request_id, actor_user_id, action, detail_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			randomUUID(),
			deviceId,
			controlPlaneLinks() ? null : requestId,
			actorUserId,
			action,
			detail == null ? null : JSON.stringify(detail),
			createdAt ?? new Date().toISOString(),
		);
}

function getLinkedDeviceRow(id) {
	return open().prepare("SELECT * FROM linked_devices WHERE id = ?").get(id);
}

function getLinkRequestRow(id) {
	if (controlPlaneLinks()) return getControlLinkRequest(id);
	return open().prepare("SELECT * FROM device_link_requests WHERE id = ?").get(id);
}

function controlPlaneLinks() {
	return isMultiOrg();
}

/** Create a pending request; callers pass hashes, never raw pairing credentials. */
export function createDeviceLinkRequest({
	id = randomUUID(),
	idempotencyKey = null,
	idempotencyFingerprint = null,
	deviceName,
	hubVersion = null,
	publicKey,
	scopes,
	pollingCredentialHash,
	expiresAt,
	createdAt = null,
}) {
	if (!deviceName?.trim() || !publicKey?.trim() || !pollingCredentialHash?.trim() || !expiresAt) {
		throw deviceError("invalid_link_request", "missing device-link request fields");
	}
	const normalizedScopes = normalizeDeviceScopes(scopes);
	const now = createdAt ?? new Date().toISOString();
	if (controlPlaneLinks()) {
		try {
			insertControlLinkRequest({
				id,
				idempotencyKey,
				idempotencyFingerprint,
				deviceName: deviceName.trim(),
				hubVersion,
				publicKey: publicKey.trim(),
				scopesJson: JSON.stringify(normalizedScopes),
				pollingCredentialHash,
				createdAt: now,
				expiresAt,
			});
			return rowToLinkRequest(getControlLinkRequest(id));
		} catch (err) {
			if (idempotencyKey && /UNIQUE constraint failed: device_link_requests.idempotency_key/.test(err.message)) {
				const existing = getControlLinkRequestByIdempotencyKey(idempotencyKey);
				if (existing?.idempotency_fingerprint === idempotencyFingerprint) {
					return { ...rowToLinkRequest(existing), idempotent: true };
				}
				throw deviceError("idempotency_conflict", "idempotency key belongs to a different request");
			}
			throw err;
		}
	}
	const database = open();
	try {
		database
			.prepare(
				`INSERT INTO device_link_requests
				 (id, idempotency_key, idempotency_fingerprint, device_name, hub_version, public_key, scopes_json,
				  polling_credential_hash, status, created_at, expires_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
			)
			.run(id, idempotencyKey, idempotencyFingerprint, deviceName.trim(), hubVersion, publicKey.trim(), JSON.stringify(normalizedScopes), pollingCredentialHash, now, expiresAt);
		writeDeviceAudit({ requestId: id, action: "link.initiated", detail: { scopes: normalizedScopes }, createdAt: now });
		return rowToLinkRequest(getLinkRequestRow(id));
	} catch (err) {
		if (idempotencyKey && /UNIQUE constraint failed: device_link_requests.idempotency_key/.test(err.message)) {
			const existing = open().prepare("SELECT * FROM device_link_requests WHERE idempotency_key = ?").get(idempotencyKey);
			if (existing?.idempotency_fingerprint === idempotencyFingerprint) {
				return { ...rowToLinkRequest(existing), idempotent: true };
			}
			throw deviceError("idempotency_conflict", "idempotency key belongs to a different request");
		}
		throw err;
	}
}

export function getDeviceLinkRequest(id) {
	return rowToLinkRequest(getLinkRequestRow(id));
}

/** Internal lookup for Target-Link authentication; the hash is never returned. */
export function getDeviceLinkRequestByPollingCredentialHash(pollingCredentialHash) {
	if (controlPlaneLinks()) {
		const row = openControlDb()
			.prepare("SELECT * FROM device_link_requests WHERE polling_credential_hash = ?")
			.get(pollingCredentialHash);
		return rowToLinkRequest(row);
	}
	const row = open().prepare("SELECT * FROM device_link_requests WHERE polling_credential_hash = ?").get(pollingCredentialHash);
	return rowToLinkRequest(row);
}

/** Authenticate a pending pairing credential without exposing its stored hash. */
export function authenticateDeviceLinkRequest({ requestId, pollingCredentialHash, now = new Date().toISOString() }) {
	if (controlPlaneLinks()) {
		const row = authenticateControlLinkRequest({ requestId, pollingCredentialHash });
		if (!row) return null;
		if ((row.status === "pending" || row.status === "approved") && row.expires_at <= now) {
			expireControlLinkRequest(requestId);
			return null;
		}
		return rowToLinkRequest(row);
	}
	const row = open()
		.prepare("SELECT * FROM device_link_requests WHERE id = ? AND polling_credential_hash = ?")
		.get(requestId, pollingCredentialHash);
	if (!row) return null;
	if ((row.status === "pending" || row.status === "approved") && row.expires_at <= now) {
		open().prepare("UPDATE device_link_requests SET status = 'expired' WHERE id = ? AND status IN ('pending', 'approved')").run(requestId);
		writeDeviceAudit({ requestId, action: "link.expired", createdAt: now });
		return null;
	}
	return rowToLinkRequest(row);
}

/** Approve or deny only a live pending request and only for an existing human owner. */
export function decideDeviceLinkRequest({ requestId, ownerUserId, decision, decidedAt = null }) {
	if (decision !== "approved" && decision !== "denied") throw deviceError("invalid_link_decision", "invalid link decision");
	if (!getAuthUserById(ownerUserId)) throw deviceError("owner_not_found", "link owner does not exist");
	const now = decidedAt ?? new Date().toISOString();
	if (controlPlaneLinks()) {
		const request = getControlLinkRequest(requestId);
		if (!request) throw deviceError("link_request_not_found", "link request does not exist");
		const orgId = currentOrgId();
		if (request.org_id && orgId && request.org_id !== orgId) {
			throw deviceError("link_request_not_found", "link request does not exist");
		}
		if (request.status === decision && request.owner_user_id === ownerUserId) {
			return { ...rowToLinkRequest(request), idempotent: true };
		}
		if (request.status !== "pending" || request.expires_at <= now) {
			if (request.status === "pending" && request.expires_at <= now) expireControlLinkRequest(requestId);
			throw deviceError("invalid_link_state", "link request is no longer pending");
		}
		const info = updateControlLinkRequestDecision({ requestId, decision, ownerUserId, orgId, decidedAt: now });
		if (info.changes !== 1) throw deviceError("invalid_link_state", "link request state changed");
		writeDeviceAudit({ requestId, actorUserId: ownerUserId, action: `link.${decision}`, createdAt: now });
		return rowToLinkRequest(getControlLinkRequest(requestId));
	}
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		const request = getLinkRequestRow(requestId);
		if (!request) throw deviceError("link_request_not_found", "link request does not exist");
		if (request.status === decision && request.owner_user_id === ownerUserId) {
			database.exec("COMMIT");
			return { ...rowToLinkRequest(request), idempotent: true };
		}
		if (request.status !== "pending" || request.expires_at <= now) {
			if (request.status === "pending" && request.expires_at <= now) {
				database.prepare("UPDATE device_link_requests SET status = 'expired' WHERE id = ? AND status = 'pending'").run(requestId);
			}
			throw deviceError("invalid_link_state", "link request is no longer pending");
		}
		const info = database
			.prepare(
				`UPDATE device_link_requests SET status = ?, owner_user_id = ?, decided_at = ?
				 WHERE id = ? AND status = 'pending'`,
			)
			.run(decision, ownerUserId, now, requestId);
		if (info.changes !== 1) throw deviceError("invalid_link_state", "link request state changed");
		writeDeviceAudit({ requestId, actorUserId: ownerUserId, action: `link.${decision}`, createdAt: now });
		const decided = rowToLinkRequest(getLinkRequestRow(requestId));
		database.exec("COMMIT");
		return decided;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

function insertLinkedDeviceFromRequest({ request, deviceId, deviceSecretHash, now, credentialExpiresAt }) {
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		if (!getAuthUserById(request.owner_user_id)) throw deviceError("owner_not_found", "link owner does not exist");
		database
			.prepare(
				`INSERT INTO linked_devices
				 (id, owner_user_id, name, hub_version, public_key, scopes_json, status, credential_version, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
			)
			.run(deviceId, request.owner_user_id, request.device_name, request.hub_version, request.public_key, request.scopes_json, now, now);
		database
			.prepare(
				`INSERT INTO device_credentials (device_id, version, secret_hash, issued_at, expires_at)
				 VALUES (?, 1, ?, ?, ?)`,
			)
			.run(deviceId, deviceSecretHash, now, credentialExpiresAt);
		writeDeviceAudit({ deviceId, requestId: request.id, actorUserId: request.owner_user_id, action: "link.consumed", createdAt: now });
		const device = rowToLinkedDevice(getLinkedDeviceRow(deviceId));
		database.exec("COMMIT");
		return device;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/**
 * Atomically materialize an approved request. Both hashes are supplied by the
 * route layer; neither the raw polling credential nor device secret reaches DB.
 */
export function consumeDeviceLinkRequest({
	requestId,
	pollingCredentialHash,
	deviceId = randomUUID(),
	deviceSecretHash,
	consumedAt = null,
	credentialExpiresAt = null,
}) {
	if (!pollingCredentialHash?.trim() || !deviceSecretHash?.trim()) throw deviceError("invalid_link_credential", "credential hash is required");
	const now = consumedAt ?? new Date().toISOString();
	if (controlPlaneLinks()) {
		const request = getControlLinkRequest(requestId);
		if (!request || request.polling_credential_hash !== pollingCredentialHash) throw deviceError("invalid_link_credential", "invalid link credential");
		if (request.status === "consumed") throw deviceError("already_consumed", "link request was already consumed");
		if (request.status !== "approved" || !request.owner_user_id || !request.org_id || request.expires_at <= now) {
			if (request.status === "approved" && request.expires_at <= now) expireControlLinkRequest(requestId);
			throw deviceError("invalid_link_state", "link request is not consumable");
		}
		const orgId = request.org_id;
		const device = runWithOrg(orgId, () =>
			insertLinkedDeviceFromRequest({ request, deviceId, deviceSecretHash, now, credentialExpiresAt }),
		);
		const consumed = consumeControlLinkRequest({ requestId, pollingCredentialHash, deviceId, consumedAt: now });
		if (consumed.changes !== 1) throw deviceError("already_consumed", "link request was already consumed");
		upsertDeviceDirectory({ deviceId, orgId });
		return device;
	}
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		const request = getLinkRequestRow(requestId);
		if (!request || request.polling_credential_hash !== pollingCredentialHash) throw deviceError("invalid_link_credential", "invalid link credential");
		if (request.status === "consumed") throw deviceError("already_consumed", "link request was already consumed");
		if (request.status !== "approved" || !request.owner_user_id || request.expires_at <= now) {
			if (request.status === "approved" && request.expires_at <= now) {
				database.prepare("UPDATE device_link_requests SET status = 'expired' WHERE id = ? AND status = 'approved'").run(requestId);
			}
			throw deviceError("invalid_link_state", "link request is not consumable");
		}
		if (!getAuthUserById(request.owner_user_id)) throw deviceError("owner_not_found", "link owner does not exist");
		database
			.prepare(
				`INSERT INTO linked_devices
				 (id, owner_user_id, name, hub_version, public_key, scopes_json, status, credential_version, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
			)
			.run(deviceId, request.owner_user_id, request.device_name, request.hub_version, request.public_key, request.scopes_json, now, now);
		database
			.prepare(
				`INSERT INTO device_credentials (device_id, version, secret_hash, issued_at, expires_at)
				 VALUES (?, 1, ?, ?, ?)`,
			)
			.run(deviceId, deviceSecretHash, now, credentialExpiresAt);
		const consumed = database
			.prepare(
				`UPDATE device_link_requests SET status = 'consumed', consumed_at = ?, device_id = ?
				 WHERE id = ? AND status = 'approved' AND polling_credential_hash = ?`,
			)
			.run(now, deviceId, requestId, pollingCredentialHash);
		if (consumed.changes !== 1) throw deviceError("already_consumed", "link request was already consumed");
		writeDeviceAudit({ deviceId, requestId, actorUserId: request.owner_user_id, action: "link.consumed", createdAt: now });
		const device = rowToLinkedDevice(getLinkedDeviceRow(deviceId));
		database.exec("COMMIT");
		upsertDeviceDirectory({ deviceId, orgId: currentOrgId() ?? DEFAULT_ORG_ID });
		return device;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

export function expireDeviceLinkRequests(now = new Date().toISOString()) {
	if (controlPlaneLinks()) {
		const rows = expireDueControlLinkRequests(now);
		return rows.length;
	}
	const database = open();
	const rows = database
		.prepare("SELECT id FROM device_link_requests WHERE status IN ('pending', 'approved') AND expires_at <= ?")
		.all(now);
	if (rows.length === 0) return 0;
	database.prepare("UPDATE device_link_requests SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at <= ?").run(now);
	for (const row of rows) writeDeviceAudit({ requestId: row.id, action: "link.expired", createdAt: now });
	return rows.length;
}

export function getLinkedDevice(id) {
	return rowToLinkedDevice(getLinkedDeviceRow(id));
}

export function listLinkedDevices({ ownerUserId = null, includeArchived = false, nowMs = Date.now() } = {}) {
	const activeClause = includeArchived ? "" : "status != 'revoked'";
	const rows = ownerUserId
		? open().prepare(`SELECT * FROM linked_devices WHERE owner_user_id = ? ${activeClause ? `AND ${activeClause}` : ""} ORDER BY created_at DESC`).all(ownerUserId)
		: open().prepare(`SELECT * FROM linked_devices ${activeClause ? `WHERE ${activeClause}` : ""} ORDER BY created_at DESC`).all();
	return rows.map((row) => rowToLinkedDevice(row, nowMs));
}

/** Authenticate the active, non-revoked credential and update last-use metadata. */
export function authenticateDevice({ deviceId, secretHash, now = new Date().toISOString() }) {
	const row = open()
		.prepare(
			`SELECT d.* FROM linked_devices d
			 JOIN device_credentials c ON c.device_id = d.id AND c.version = d.credential_version
			 WHERE d.id = ? AND c.secret_hash = ? AND d.status = 'active'
			   AND d.revoked_at IS NULL AND c.revoked_at IS NULL
			   AND (c.expires_at IS NULL OR c.expires_at > ?)`,
		)
		.get(deviceId, secretHash, now);
	if (!row) return null;
	open().prepare("UPDATE linked_devices SET last_used_at = ?, updated_at = ? WHERE id = ?").run(now, now, deviceId);
	return rowToLinkedDevice({ ...row, last_used_at: now, updated_at: now });
}

/** Authentication material is internal-only; public API mappers never expose it. */
export function getDeviceDisconnectAuthentication({ deviceId, secretHash }) {
	return open()
		.prepare(
			`SELECT d.id, d.public_key, d.scopes_json, d.status, d.revoked_at
			 FROM linked_devices d JOIN device_credentials c ON c.device_id = d.id
			 WHERE d.id = ? AND c.secret_hash = ? AND c.version = d.credential_version LIMIT 1`,
		)
		.get(deviceId, secretHash);
}

/** Atomic one-use nonce reservation for signed device requests. */
export function consumeDeviceRequestNonce({ deviceId, nonce, expiresAt }) {
	try {
		open().prepare("DELETE FROM device_request_nonces WHERE expires_at <= ?").run(new Date().toISOString());
		open().prepare("INSERT INTO device_request_nonces (device_id, nonce, expires_at) VALUES (?, ?, ?)").run(deviceId, nonce, expiresAt);
		return true;
	} catch {
		return false;
	}
}

/** Supersede exactly the active credential; the returned object never exposes a hash. */
export function rotateDeviceCredential({ deviceId, currentSecretHash, newSecretHash, expiresAt = null, rotatedAt = null }) {
	if (!currentSecretHash?.trim() || !newSecretHash?.trim()) throw deviceError("invalid_device_credential", "credential hashes are required");
	const now = rotatedAt ?? new Date().toISOString();
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		const device = getLinkedDeviceRow(deviceId);
		if (!device || device.status !== "active" || device.revoked_at) throw deviceError("device_not_active", "device is not active");
		const credential = database
			.prepare("SELECT * FROM device_credentials WHERE device_id = ? AND version = ? AND revoked_at IS NULL")
			.get(deviceId, device.credential_version);
		if (!credential || credential.secret_hash !== currentSecretHash) throw deviceError("invalid_device_credential", "invalid device credential");
		const nextVersion = device.credential_version + 1;
		database.prepare("UPDATE device_credentials SET revoked_at = ? WHERE device_id = ? AND version = ? AND revoked_at IS NULL").run(now, deviceId, device.credential_version);
		database
			.prepare("INSERT INTO device_credentials (device_id, version, secret_hash, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)")
			.run(deviceId, nextVersion, newSecretHash, now, expiresAt);
		database
			.prepare("UPDATE linked_devices SET credential_version = ?, updated_at = ? WHERE id = ? AND status = 'active'")
			.run(nextVersion, now, deviceId);
		writeDeviceAudit({ deviceId, action: "credential.rotated", createdAt: now });
		const rotated = rowToLinkedDevice(getLinkedDeviceRow(deviceId));
		database.exec("COMMIT");
		return rotated;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

export function revokeLinkedDevice({ deviceId, actorUserId, reason = null, revokedAt = null }) {
	if (!getAuthUserById(actorUserId)) throw deviceError("owner_not_found", "revocation actor does not exist");
	const now = revokedAt ?? new Date().toISOString();
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		const device = getLinkedDeviceRow(deviceId);
		if (!device) throw deviceError("device_not_found", "device does not exist");
		if (device.status === "revoked") {
			database.exec("COMMIT");
			return { ...rowToLinkedDevice(device), idempotent: true };
		}
		database
			.prepare(
				`UPDATE linked_devices
				 SET status = 'revoked', revoked_at = ?, revoked_by_user_id = ?, revocation_reason = ?, updated_at = ?
				 WHERE id = ? AND status != 'revoked'`,
			)
			.run(now, actorUserId, reason, now, deviceId);
		database.prepare("UPDATE device_credentials SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").run(now, deviceId);
		database.prepare("UPDATE clients SET status = 'archived' WHERE device_id = ? AND status != 'archived'").run(deviceId);
		dropDeviceTargetSnapshots(database, deviceId);
		writeDeviceAudit({ deviceId, actorUserId, action: "device.revoked", detail: reason ? { reason } : null, createdAt: now });
		const revoked = rowToLinkedDevice(getLinkedDeviceRow(deviceId));
		database.exec("COMMIT");
		return revoked;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/** Device-authenticated remote disconnect. A known revoked credential is safe to replay only here. */
export function disconnectLinkedDevice({ deviceId, secretHash, disconnectedAt = null }) {
	const now = disconnectedAt ?? new Date().toISOString();
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		const credential = database
			.prepare("SELECT d.* FROM linked_devices d JOIN device_credentials c ON c.device_id = d.id WHERE d.id = ? AND c.secret_hash = ? LIMIT 1")
			.get(deviceId, secretHash);
		if (!credential) throw deviceError("invalid_device_credential", "invalid device credential");
		if (credential.status !== "revoked" && !parseDeviceScopes(credential.scopes_json).includes("sync:write")) {
			throw deviceError("scope_forbidden", "device cannot disconnect remote sync");
		}
		if (credential.status === "revoked") {
			database.exec("COMMIT");
			return { device: rowToLinkedDevice(credential), idempotent: true };
		}
		database.prepare("UPDATE linked_devices SET status = 'revoked', revoked_at = ?, revocation_reason = 'device_disconnected', updated_at = ? WHERE id = ?").run(now, now, deviceId);
		database.prepare("UPDATE device_credentials SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").run(now, deviceId);
		database.prepare("UPDATE clients SET status = 'archived' WHERE device_id = ? AND status != 'archived'").run(deviceId);
		dropDeviceTargetSnapshots(database, deviceId);
		writeDeviceAudit({ deviceId, action: "device.disconnected", createdAt: now });
		const device = rowToLinkedDevice(getLinkedDeviceRow(deviceId));
		database.exec("COMMIT");
		return { device, idempotent: false };
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

export function listDeviceAudit({ deviceId = null, requestId = null, limit = 100 } = {}) {
	const capped = Math.max(1, Math.min(500, limit));
	const clause = deviceId ? "WHERE device_id = ?" : requestId ? "WHERE request_id = ?" : "";
	const param = deviceId ?? requestId;
	const rows = param
		? open().prepare(`SELECT * FROM device_audit ${clause} ORDER BY created_at DESC LIMIT ?`).all(param, capped)
		: open().prepare("SELECT * FROM device_audit ORDER BY created_at DESC LIMIT ?").all(capped);
	return rows.map((row) => ({
		id: row.id,
		deviceId: row.device_id,
		requestId: row.request_id,
		actorUserId: row.actor_user_id,
		action: row.action,
		detail: row.detail_json ? JSON.parse(row.detail_json) : null,
		createdAt: row.created_at,
	}));
}

export async function adminHasDefaultPassword() {
	const user = getAuthUserByEmail(DEFAULT_ADMIN_EMAIL);
	if (!user?.passwordHash) return false;
	const { verifyPassword } = await import("./auth.mjs");
	return await verifyPassword(DEFAULT_ADMIN_PASSWORD, user.passwordHash);
}

/**
 * Owner of a workflow_id is the owner_user_id of its first stored event
 * (earliest received_at, then rowid). Missing workflows are exists: false.
 */
export function workflowOwner(workflowId) {
	if (typeof workflowId !== "string" || !workflowId) return { exists: false, ownerUserId: null };
	const row = open()
		.prepare(
			`SELECT owner_user_id FROM events
			 WHERE workflow_id = ?
			 ORDER BY received_at ASC, rowid ASC
			 LIMIT 1`,
		)
		.get(workflowId);
	if (!row) return { exists: false, ownerUserId: null };
	return { exists: true, ownerUserId: row.owner_user_id ?? null };
}

/** True when this instance_id already belongs to a linked hub. */
export function instanceOwnedByDevice(instanceId) {
	if (typeof instanceId !== "string" || !instanceId) return false;
	const row = open()
		.prepare("SELECT owner_user_id, device_id FROM instances WHERE instance_id = ?")
		.get(instanceId);
	if (!row) return false;
	return row.owner_user_id != null || row.device_id != null;
}

export function eventExists(eventId) {
	if (typeof eventId !== "string" || !eventId) return false;
	return Boolean(open().prepare("SELECT 1 FROM events WHERE id = ?").get(eventId));
}

/** Upsert the instance identity carried by a batch envelope. */
export function upsertInstance(batch, nowIso, device = null) {
	open()
		.prepare(
			`INSERT INTO instances (instance_id, display_name, version, first_seen_at, last_seen_at, events_count, device_id, owner_user_id)
			 VALUES (?, ?, ?, ?, ?, 0, ?, ?)
			 ON CONFLICT(instance_id) DO UPDATE SET
			   display_name = COALESCE(excluded.display_name, instances.display_name),
			   version      = COALESCE(excluded.version, instances.version),
			   last_seen_at = excluded.last_seen_at,
			   device_id = COALESCE(excluded.device_id, instances.device_id),
			   owner_user_id = COALESCE(excluded.owner_user_id, instances.owner_user_id)`,
		)
		.run(
			batch.instance_id,
			batch.user?.display_name ?? null,
			batch.version ?? null,
			nowIso,
			nowIso,
			device?.id ?? null,
			device?.ownerUserId ?? null,
		);
}

/**
 * Insert one event idempotently. Returns "inserted" | "duplicate" | "rejected".
 * A missing id is the only hard reject (we can't dedupe it); everything else is
 * stored as-is.
 */
/** A workflow.plan payload is a usable snapshot when it carries a steps array. */
export function planHasSteps(data) {
	return data != null && typeof data === "object" && Array.isArray(data.steps);
}

/**
 * Deletes one batch (at most 2000 rows) of a workflow's plan snapshots of the
 * same owner that are older than the stored plan at (receivedAt, rowid), unless a pending
 * otel_outbox row still references them. Returns the number of rows removed.
 */
const PLAN_BATCH_ROWS = 2000;
function pruneOlderPlans(d, workflowId, ownerUserId, stored) {
	return d
		.prepare(
			`DELETE FROM events WHERE rowid IN (
			   SELECT e.rowid FROM events e
			   WHERE e.kind = 'workflow.plan' AND e.workflow_id = ? AND e.owner_user_id IS ?
			     AND (e.received_at < ? OR (e.received_at = ? AND e.rowid < ?))
			     AND NOT EXISTS (SELECT 1 FROM otel_outbox o WHERE o.event_id = e.id AND o.status = 'pending')
			   LIMIT ${PLAN_BATCH_ROWS})`,
		)
		.run(workflowId, ownerUserId, stored.at, stored.at, stored.rid).changes;
}

/** The Target a `target.*` payload is about, or null when it names none. */
function targetIdOf(data) {
	return typeof data?.target_id === "string" && data.target_id ? data.target_id : null;
}

const TARGET_EVENT_KINDS = new Set(["target.snapshot", "target.log", "target.removed"]);

/** The Target an ingested event is about: a `target.*` kind that names one, else null. */
export function targetEventId(event) {
	return event && TARGET_EVENT_KINDS.has(event.kind) ? targetIdOf(event.data) : null;
}

/**
 * Who a Target id belongs to, for the ingest check (docs/targets.md, "Ownership"):
 * the owner of its first event that has one; with none, the instance that sent its
 * first event. `exists: false` when nothing about it is stored. One literal kind per
 * branch, so each one uses idx_events_target.
 */
export function targetOwner(targetId) {
	if (typeof targetId !== "string" || !targetId) return { exists: false, ownerUserId: null, instanceId: null };
	const branch = (kind) =>
		`SELECT owner_user_id AS ownerUserId, instance_id AS instanceId, received_at AS at, rowid AS rid FROM events
		 WHERE kind = '${kind}' AND json_extract(data, '$.target_id') = ?`;
	const row = open()
		.prepare(
			`SELECT ownerUserId, instanceId FROM (${[...TARGET_EVENT_KINDS].map(branch).join(" UNION ALL ")})
			 ORDER BY ownerUserId IS NULL, at, rid LIMIT 1`,
		)
		.get(targetId, targetId, targetId);
	if (!row) return { exists: false, ownerUserId: null, instanceId: null };
	return { exists: true, ownerUserId: row.ownerUserId ?? null, instanceId: row.ownerUserId == null ? row.instanceId : null };
}

/**
 * Deletes a Target's stored snapshots: the ones older than the stored snapshot
 * `before` (receivedAt, rowid), or all of them without it. A linked sender replaces
 * its own owner's snapshots and the ones with no owner (the hub's own from before it
 * was linked: the ingest check lets a linked owner take over only an unowned Target).
 * A sender with no owner replaces only the unowned snapshots of its own instance.
 * Never another owner's. Its `target.log` events are not touched. (No Target event is
 * ever exported, so there is no pending otel_outbox row to respect.)
 */
function deleteTargetSnapshots(d, targetId, ownerUserId, instanceId, before = null) {
	const older = before ? " AND (received_at < ? OR (received_at = ? AND rowid < ?))" : "";
	const mine = ownerUserId == null ? "owner_user_id IS NULL AND instance_id = ?" : "(owner_user_id = ? OR owner_user_id IS NULL)";
	d.prepare(
		`DELETE FROM events
		 WHERE kind = 'target.snapshot' AND json_extract(data, '$.target_id') = ?
		   AND ${mine}${older}`,
	).run(targetId, ownerUserId ?? instanceId, ...(before ? [before.at, before.at, before.rid] : []));
}

/**
 * When a device's link ends (revoked, or disconnected by its hub) its Targets stop
 * being reported: the server will never get their next change or their removal, so
 * their snapshots go. Their `target.log` events stay, like after a `target.removed`.
 * A linked device always reports with its own id as the instance id.
 */
function dropDeviceTargetSnapshots(d, deviceId) {
	d.prepare("DELETE FROM events WHERE kind = 'target.snapshot' AND instance_id = ?").run(deviceId);
}

/**
 * Stores one event idempotently. Returns "inserted" | "duplicate" | "rejected".
 * A missing id is the only hard reject. Some kinds also delete what they replace, in
 * the same savepoint, so the insert and the delete are one unit:
 *
 * - a workflow.plan whose payload has a steps array deletes that workflow's older plan
 *   snapshots (same owner). A plan without steps deletes nothing;
 * - a target.snapshot deletes that Target's older snapshots;
 * - a target.removed deletes all of them. It does so even as a duplicate: a hub that
 *   re-sends a whole batch stores again the snapshots that came before the removal,
 *   because the first delivery deleted them.
 */
export function insertEvent(instanceId, version, event, nowIso, device = null) {
	if (!event || typeof event.id !== "string" || typeof event.kind !== "string") return "rejected";
	const d = open();
	d.exec("SAVEPOINT store_event");
	try {
		const info = d
			.prepare(
				`INSERT OR IGNORE INTO events (id, instance_id, kind, workflow_id, session_id, version, created_at, received_at, data, device_id, owner_user_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				event.id,
				instanceId,
				event.kind,
				event.workflow_id ?? null,
				event.session_id ?? null,
				version ?? null,
				typeof event.created_at === "string" ? event.created_at : null,
				nowIso,
				JSON.stringify(event.data ?? {}),
				device?.id ?? null,
				device?.ownerUserId ?? null,
			);
		const outcome = info.changes > 0 ? "inserted" : "duplicate";
		if (outcome === "inserted" && event.kind === "workflow.plan" && typeof event.workflow_id === "string" && event.workflow_id && planHasSteps(event.data)) {
			const stored = d.prepare("SELECT rowid AS rid, received_at AS at FROM events WHERE id = ?").get(event.id);
			pruneOlderPlans(d, event.workflow_id, device?.ownerUserId ?? null, stored);
		}
		const targetId = event.kind === "target.snapshot" || event.kind === "target.removed" ? targetIdOf(event.data) : null;
		if (targetId && event.kind === "target.removed") {
			deleteTargetSnapshots(d, targetId, device?.ownerUserId ?? null, instanceId);
		} else if (targetId && outcome === "inserted") {
			const stored = d.prepare("SELECT rowid AS rid, received_at AS at FROM events WHERE id = ?").get(event.id);
			deleteTargetSnapshots(d, targetId, device?.ownerUserId ?? null, instanceId, stored);
		}
		d.exec("RELEASE store_event");
		return outcome;
	} catch (err) {
		d.exec("ROLLBACK TO store_event");
		d.exec("RELEASE store_event");
		throw err;
	}
}

/** Bump an instance's stored event counter by however many rows we actually added. */
export function bumpInstanceCount(instanceId, added) {
	if (added <= 0) return;
	open().prepare("UPDATE instances SET events_count = events_count + ? WHERE instance_id = ?").run(added, instanceId);
}

// --- Read side, for the dashboard API -------------------------------------

/**
 * Extra `AND [alias.]owner_user_id = ?` plus the bind, or nothing when
 * unrestricted — the unscoped SQL stays identical to the path without an owner.
 */
function ownerScope(ownerUserId, alias = "") {
	if (ownerUserId == null) return { and: "", params: [] };
	const col = alias ? `${alias}.owner_user_id` : "owner_user_id";
	return { and: ` AND ${col} = ?`, params: [ownerUserId] };
}

/**
 * The events of a workflow's own conversation. A standalone step's
 * `usage.snapshot` and `conversation.snapshot` carry `data.standalone: true`:
 * what they say of an agent or a session is that step's, never the workflow's.
 */
function notStandalone(alias = "") {
	return `json_extract(${alias ? `${alias}.` : ""}data, '$.standalone') IS NOT 1`;
}

/**
 * Shared WHERE builder for the dashboard filters. `user` is the instance's
 * display name (what the operator recognises); it resolves to every instance
 * carrying that name, so two machines reporting as the same user filter
 * together. `from`/`to` bound `received_at` (ISO strings compare lexically).
 * `ownerUserId` scopes rows to that dashboard account; omit it (null) for the
 * unrestricted query the "view all" permission uses.
 */
function eventFilterWhere({ kind = null, instanceId = null, workflowId = null, workflowIds = null, user = null, agent = null, sandbox = null, from = null, to = null, ownerUserId = null } = {}) {
	const clauses = [];
	const params = [];
	if (kind) {
		clauses.push("kind = ?");
		params.push(kind);
	}
	if (instanceId) {
		clauses.push("instance_id = ?");
		params.push(instanceId);
	}
	if (workflowId) {
		clauses.push("workflow_id = ?");
		params.push(workflowId);
	}
	if (workflowIds) {
		clauses.push(`workflow_id IN (${workflowIds.map(() => "?").join(",")})`);
		params.push(...workflowIds);
	}
	// Agent/sandbox live inside workflow-scoped event payloads (workflow.created/
	// workflow.updated, the usage of each conversation, a standalone step's start), not in
	// columns — so filtering by them means "events of the workflows that reported this value".
	// An agent that worked on a workflow finds it whatever agent the workflow has now
	// (contract S1), and a standalone step's agent counts too: it worked on the workflow (see
	// workflowsOfAgentSql). Instance-level events (heartbeat) have no workflow and drop out,
	// which is correct: they belong to no agent.
	if (agent) {
		clauses.push(`workflow_id IN (${workflowsOfAgentSql()})`);
		params.push(agent, agent);
	}
	if (sandbox) {
		clauses.push("workflow_id IN (SELECT workflow_id FROM events WHERE json_extract(data, '$.sandbox') = ?)");
		params.push(sandbox);
	}
	if (user) {
		clauses.push(`instance_id IN (SELECT instance_id FROM instances WHERE ${INSTANCE_USER_SQL} = ?)`);
		params.push(user);
	}
	if (from) {
		clauses.push("received_at >= ?");
		params.push(from);
	}
	if (to) {
		clauses.push("received_at <= ?");
		params.push(to);
	}
	if (ownerUserId != null) {
		clauses.push("owner_user_id = ?");
		params.push(ownerUserId);
	}
	return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

/**
 * Effective reporting-user name of an `instances` row: its reported display
 * name, else the email of the account that owns the (device-linked) instance.
 * Device-linked instances never send a display name, so without the fallback
 * every one of them showed up as "anonymous".
 */
const INSTANCE_USER_SQL =
	"COALESCE(NULLIF(display_name, ''), (SELECT email FROM auth_users WHERE auth_users.id = instances.owner_user_id), '')";

/** The distinct reporting users (instance display names) for the filter dropdown. */
export function listUsers({ ownerUserId } = {}) {
	const ownWhere = ownerUserId != null ? " WHERE owner_user_id = ?" : "";
	const ownParams = ownerUserId != null ? [ownerUserId] : [];
	return open()
		.prepare(
			`SELECT COALESCE(NULLIF(${INSTANCE_USER_SQL}, ''), 'anonymous') AS name,
			        COUNT(*) AS instances,
			        SUM(events_count) AS events,
			        MAX(last_seen_at) AS last_seen_at
			 FROM instances${ownWhere} GROUP BY name ORDER BY events DESC`,
		)
		.all(...ownParams)
		.map((r) => ({ name: r.name, instances: r.instances, events: r.events ?? 0, lastSeenAt: r.last_seen_at }));
}

export function listInstances({ ownerUserId } = {}) {
	const ownWhere = ownerUserId != null ? " WHERE owner_user_id = ?" : "";
	const ownParams = ownerUserId != null ? [ownerUserId] : [];
	return open()
		.prepare(`SELECT * FROM instances${ownWhere} ORDER BY last_seen_at DESC`)
		.all(...ownParams)
		.map((r) => ({
			instanceId: r.instance_id,
			displayName: r.display_name,
			version: r.version,
			firstSeenAt: r.first_seen_at,
			lastSeenAt: r.last_seen_at,
			eventsCount: r.events_count,
		}));
}

export function recentEvents({ limit = 100, kind = null, instanceId = null, workflowId = null, user = null, agent = null, sandbox = null, from = null, to = null, ownerUserId = null } = {}) {
	const { where, params } = eventFilterWhere({ kind, instanceId, workflowId, user, agent, sandbox, from, to, ownerUserId });
	const rows = open()
		.prepare(`SELECT * FROM events ${where} ORDER BY received_at DESC, rowid DESC LIMIT ?`)
		.all(...params, Math.min(Math.max(1, limit), 1000));
	return rows.map(rowToEvent);
}

function rowToEvent(r) {
	let data = {};
	try {
		data = JSON.parse(r.data ?? "{}");
	} catch {
		data = { _unparsed: r.data };
	}
	return {
		id: r.id,
		instanceId: r.instance_id,
		kind: r.kind,
		workflowId: r.workflow_id,
		sessionId: r.session_id,
		version: r.version,
		createdAt: r.created_at,
		receivedAt: r.received_at,
		data,
	};
}

/**
 * The workflows an agent worked on, as a subquery of workflow ids (the agent filter's
 * IN, bound twice: the agent, then the same agent for a standalone step). Two ways:
 *  - an event that names the agent: its usage, a naming event, or a step that carries it;
 *  - a standalone step's start, which names the agent that ran it as `runner`. Its usage
 *    may never have been reported (an unreadable transcript), so the start counts too.
 * Neither way makes the agent the workflow's own: that is latestWorkflowAgents' rule.
 * Each branch is an index lookup (idx_events_agent, idx_events_standalone_runner).
 */
export function workflowsOfAgentSql() {
	return `SELECT workflow_id FROM events WHERE json_extract(data, '$.agent') = ?
		UNION SELECT workflow_id FROM events WHERE json_extract(data, '$.standalone') IS 1 AND json_extract(data, '$.runner') = ?`;
}

/**
 * The agent and sandbox facet queries behind the dropdowns: the agents the filter can find
 * (the same two ways as workflowsOfAgentSql) and the sandboxes. The expressions are the
 * ones DASHBOARD_INDEXES indexes, so these scans read only the rows that carry the field.
 * Exported so the index test can EXPLAIN this exact text.
 */
export function statsFacetSql(ownerUserId = null) {
	const own = ownerScope(ownerUserId);
	return {
		agents: `SELECT a FROM (
		  SELECT json_extract(data, '$.agent') AS a FROM events WHERE json_extract(data, '$.agent') IS NOT NULL${own.and}
		  UNION
		  SELECT json_extract(data, '$.runner') AS a FROM events WHERE json_extract(data, '$.standalone') IS 1 AND json_extract(data, '$.runner') IS NOT NULL${own.and}
		) ORDER BY a`,
		sandboxes: `SELECT DISTINCT json_extract(data, '$.sandbox') AS s FROM events WHERE json_extract(data, '$.sandbox') IS NOT NULL${own.and} ORDER BY s`,
		// `agents` has the owner clause in both of its branches; `sandboxes` has it once.
		params: own.params,
		agentParams: [...own.params, ...own.params],
	};
}

/**
 * Aggregate stats, honouring the same dashboard filters as recentEvents.
 * Event-derived numbers (totals, workflows, failures, byKind, usage) carry the
 * filters; instance-derived numbers (fleet size, versions) honour only the
 * user/instance side of them, which is what an operator narrowing to "Ada on
 * machine X last week" expects the fleet panels to answer.
 */
export function stats({ kind = null, instanceId = null, workflowId = null, user = null, agent = null, sandbox = null, from = null, to = null, ownerUserId = null } = {}) {
	const d = open();
	const ev = eventFilterWhere({ kind, instanceId, workflowId, user, agent, sandbox, from, to, ownerUserId });
	const and = (extra) => (ev.where ? `${ev.where} AND ${extra}` : `WHERE ${extra}`);

	const totalEvents = d.prepare(`SELECT COUNT(*) AS n FROM events ${ev.where}`).get(...ev.params).n;

	// Instances: filtered by the identity filters only (a date range must not
	// shrink the fleet list itself). Own-scope also pins instances.owner_user_id.
	const instClauses = [];
	const instParams = [];
	if (instanceId) {
		instClauses.push("instance_id = ?");
		instParams.push(instanceId);
	}
	if (user) {
		instClauses.push(`${INSTANCE_USER_SQL} = ?`);
		instParams.push(user);
	}
	if (ownerUserId != null) {
		instClauses.push("owner_user_id = ?");
		instParams.push(ownerUserId);
	}
	const instWhere = instClauses.length ? `WHERE ${instClauses.join(" AND ")}` : "";
	const totalInstances = d.prepare(`SELECT COUNT(*) AS n FROM instances ${instWhere}`).get(...instParams).n;

	const workflows = d
		.prepare(`SELECT COUNT(DISTINCT workflow_id) AS n FROM events ${and("workflow_id IS NOT NULL")}`)
		.get(...ev.params).n;
	// Steps that are failed NOW, not every failure ever recorded. A step that
	// failed and was then re-run successfully is not a standing failure, but
	// counting `step.failed` rows made it one permanently — the dashboard kept
	// reporting a failure for a workflow whose every step had since passed.
	// So: per step, keep only its latest lifecycle event, then count the failures.
	// A lifecycle event with no `step_id` can't be grouped with its siblings, so
	// it partitions by its own event id — it is its own one-event step, which
	// keeps the old counting for anything that doesn't identify its step.
	const failures = d
		.prepare(
			`SELECT COUNT(*) AS n FROM (
			   SELECT kind AS final_kind,
			          ROW_NUMBER() OVER (
			            PARTITION BY workflow_id, COALESCE(json_extract(data, '$.step_id'), id)
			            ORDER BY received_at DESC, rowid DESC
			          ) AS rn
			   FROM events
			   ${and("kind IN ('step.added','step.started','step.waiting','step.done','step.failed')")}
			 ) WHERE rn = 1 AND final_kind = 'step.failed'`,
		)
		.get(...ev.params).n;
	// Kinds with equal counts come back in the order the planner gives them, as they
	// always have. A workflow filter is pinned to idx_events_workflow: the covering
	// (workflow_id, kind, received_at) index would reorder those ties, and the
	// dashboard must keep returning exactly what it returned before.
	const byKindFrom = workflowId ? "events INDEXED BY idx_events_workflow" : "events";
	const byKind = d
		.prepare(`SELECT kind, COUNT(*) AS n FROM ${byKindFrom} ${ev.where} GROUP BY kind ORDER BY n DESC`)
		.all(...ev.params)
		.map((r) => ({ kind: r.kind, count: r.n }));
	const byVersion = d
		.prepare(`SELECT version, COUNT(*) AS n FROM instances ${instWhere} GROUP BY version ORDER BY n DESC`)
		.all(...instParams)
		.map((r) => ({ version: r.version ?? "unknown", count: r.n }));
	// The distinct agents/sandboxes ever reported, for the filter dropdowns.
	// Deliberately unfiltered by the dashboard filters: the options must stay
	// put while one of them is selected (same trick the UI pulls with an
	// unfiltered /api/stats for kinds). Own-scope still hides other accounts.
	const facets = statsFacetSql(ownerUserId);
	const agents = d
		.prepare(facets.agents)
		.all(...facets.agentParams)
		.map((r) => r.a);
	const sandboxes = d
		.prepare(facets.sandboxes)
		.all(...facets.params)
		.map((r) => r.s);
	// Last snapshot per session, summed — see `latestUsageTotals` for why summing
	// the snapshots themselves multiplies the real spend.
	const usage = latestUsageTotals(and("kind = 'usage.snapshot'"), ev.params);
	const cost = sumCosts(
		pricedLatestSessions(and("kind = 'usage.snapshot'"), ev.params, ownerUserId).map((x) => x.priced),
	);
	return {
		totalEvents,
		totalInstances,
		workflows,
		failures,
		byKind,
		byVersion,
		agents,
		sandboxes,
		usage: { inputTokens: usage.input, outputTokens: usage.output, costUsd: cost.costUsd, unpricedSessions: cost.unpricedSessions },
	};
}

// --- Workflow aggregation (the workflow-centric dashboard views) ------------
//
// The hub reports a workflow two ways, and the difference matters:
//
//  - as a STREAM of events (§7): workflow.created opens it, step.added records
//    the plan, step.started/done/failed/judged track execution. The stream is
//    the TIMELINE — durations, token attribution, what happened when. It cannot
//    be trusted to describe the present, because a single dropped event leaves
//    its last word standing forever (a finished step stuck reading `running`),
//    and edits/removals/reorders were never in the stream at all.
//
//  - as a `workflow.plan` SNAPSHOT: the whole step list, with every field the
//    operator's canvas lays out from, re-sent whenever the plan changes. This
//    is the PRESENT, and it self-heals — a lost event is corrected by the next
//    snapshot rather than living forever.
//
// So: the snapshot wins wherever it exists, and the stream fold below stays as
// the fallback for a hub too old to send one.

/**
 * The newest `workflow.plan` per workflow id. Rows come oldest-first so the
 * last write per workflow IS the latest; a snapshot that won't parse is simply
 * not a snapshot, and that workflow falls back to the event fold.
 */
function latestPlans(workflowIds, ownerUserId = null) {
	const out = new Map();
	if (workflowIds.length === 0) return out;
	const own = ownerScope(ownerUserId);
	// Newest first, one workflow at a time: the first snapshot that parses and
	// carries a steps array is the answer, so the older (large) snapshots behind
	// it are never read. Same rule as before: an unusable newest snapshot falls
	// back to the next older one.
	const newestFirst = open().prepare(
		`SELECT data, received_at AS at
		 FROM events
		 WHERE kind = 'workflow.plan' AND workflow_id = ?${own.and}
		 ORDER BY received_at DESC, rowid DESC`,
	);
	for (const workflowId of workflowIds) {
		for (const r of newestFirst.iterate(workflowId, ...own.params)) {
			try {
				const data = JSON.parse(r.data ?? "{}");
				if (Array.isArray(data.steps)) {
					out.set(workflowId, { ...data, receivedAt: r.at });
					break;
				}
			} catch {
				// Unparseable snapshot: try the next older one.
			}
		}
	}
	return out;
}

/** A reported recovery model: a non-blank string, else null. */
function readRecoveryModel(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** A reported recovery effort: a non-blank string, else null (the CLI default, or a hub from before efforts). */
function readRecoveryEffort(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** A plan's task steps — the context step is real, but it is not one of the N. */
function planTaskSteps(plan) {
	return plan ? plan.steps.filter((s) => s && s.kind !== "context") : null;
}

/**
 * A `usage.snapshot` payload, read the way the operator's own client reads it.
 *
 * The hub used to report only the bare `input_tokens` field, which counts the
 * UNCACHED input alone. With prompt caching on that is a rounding error: one
 * real session reported 416 there against 16,015,192 tokens actually sent, and
 * this dashboard's INPUT TOKENS tile duly said 416 where the client said
 * "in 16.0M". Newer hubs send the full total under `input_tokens` and keep the
 * parts beside it (`input_tokens_uncached` / `cache_creation` / `cache_read`),
 * plus the context window, the model and the turn count the client prints.
 *
 * The old rows already carry `cache_read` and `cache_creation`, so history is
 * correctable on READ — no migration, and nothing a client once sent is
 * rewritten:
 *
 *   old shape → input_tokens + cache_creation + cache_read
 *   new shape → input_tokens, untouched (re-adding the parts would count
 *               ~16M of it twice)
 *
 * A payload is new-shape when it carries a field only the new hub sends:
 * `input_tokens_uncached` or `context_window`.
 */
export function isNewUsageShape(data) {
	return !!data && (data.input_tokens_uncached != null || data.context_window != null);
}

/** One `usage.snapshot` payload → the camelCase shape the dashboard reads. */
export function normalizeUsageSnapshot(data) {
	const d = data ?? {};
	const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	const isNew = isNewUsageShape(d);
	const cacheCreation = num(d.cache_creation);
	const cacheRead = num(d.cache_read);
	const uncached = isNew ? num(d.input_tokens_uncached) : num(d.input_tokens);
	const inputTokens = isNew ? num(d.input_tokens) : uncached + cacheCreation + cacheRead;
	const contextTokens = num(d.context_tokens);
	const contextWindow = num(d.context_window);
	return {
		inputTokens,
		outputTokens: num(d.output_tokens),
		...(typeof d.reasoning_tokens === "number" ? { reasoningTokens: num(d.reasoning_tokens) } : {}),
		...(d.context_estimated === true ? { contextEstimated: true } : {}),
		inputTokensUncached: uncached,
		cacheCreation,
		cacheRead,
		contextTokens,
		contextWindow,
		contextPct:
			typeof d.context_pct === "number" ? d.context_pct : contextWindow > 0 ? (100 * contextTokens) / contextWindow : 0,
		model: typeof d.model === "string" ? d.model : null,
		turns: num(d.turns),
		includesSubagents: d.includes_subagents === true,
		compacted: d.compacted === true,
		costUsd: typeof d.cost_usd === "number" ? d.cost_usd : null,
	};
}

/**
 * `normalizeUsageSnapshot`'s input rule as a SQL expression, so the aggregate
 * sums below correct history in the same place SQLite is already summing it.
 * Kept beside the JS version on purpose — `test/usage.test.mjs` asserts the two
 * agree on the same fixtures, which is what stops them drifting apart.
 */
const INPUT_TOKENS_SQL = `CASE
			            WHEN json_extract(data, '$.input_tokens_uncached') IS NOT NULL
			              OR json_extract(data, '$.context_window') IS NOT NULL
			            THEN COALESCE(json_extract(data, '$.input_tokens'), 0)
			            ELSE COALESCE(json_extract(data, '$.input_tokens'), 0)
			               + COALESCE(json_extract(data, '$.cache_creation'), 0)
			               + COALESCE(json_extract(data, '$.cache_read'), 0)
			          END`;

/**
 * Token totals, counted correctly.
 *
 * A `usage.snapshot` carries the RUNNING TOTAL of its Claude session, not that
 * step's own spend — the hub re-reads the whole transcript each time. Summing
 * the snapshots therefore counts every earlier turn again on every step: a
 * three-step workflow reporting 1600 → 1872 → 1932 was displayed as 5404 when
 * it had actually spent 1932, and the error grows with every step.
 *
 * The right total is the LAST snapshot per session, summed across sessions —
 * sessions are genuinely separate spends, snapshots within one are not.
 *
 * `extraWhere`/`params` scope it to whatever the caller is totalling (one
 * workflow, or a filtered dashboard).
 */
function latestUsageTotals(extraWhere, params) {
	const row = open()
		.prepare(
			`SELECT COALESCE(SUM(t.input), 0) AS input, COALESCE(SUM(t.output), 0) AS output
			 FROM (
			   SELECT ${INPUT_TOKENS_SQL} AS input,
			          COALESCE(json_extract(data, '$.output_tokens'), 0) AS output,
			          ROW_NUMBER() OVER (
			            PARTITION BY workflow_id, COALESCE(session_id, '')
			            ORDER BY received_at DESC, rowid DESC
			          ) AS rn
			   FROM events
			   ${extraWhere}
			 ) t
			 WHERE t.rn = 1`,
		)
		.get(...params);
	return { input: row?.input ?? 0, output: row?.output ?? 0 };
}

/**
 * One workflow's usage, per session, the way the client states it.
 *
 * Same counting rule as `latestUsageTotals` — the LAST snapshot of each session
 * — but it keeps the snapshots whole instead of summing them down to two
 * numbers, because the context meter, the turn count and the model belong to a
 * session and cannot be added up across several. Newest session first.
 *
 * `sessions` is the workflow's own conversation, so its first entry is the one
 * the context meter reads. A standalone step runs in a session of its own, which
 * is listed apart, in `standaloneSessions`, with its step. The totals are what
 * the workflow spent: both.
 */
export function workflowUsage(workflowId, ownerUserId = null) {
	const own = ownerScope(ownerUserId);
	const when = agentWhenTaken("t", "t.takenAt", ownerUserId);
	const rows = open()
		.prepare(
			`SELECT t.session_id AS sessionId, t.data AS data, t.received_at AS receivedAt, ${when.sql} AS agentWhenTaken
			 FROM (
			   SELECT session_id, data, received_at, workflow_id, ${takenAtSql()} AS takenAt,
			          ROW_NUMBER() OVER (
			            PARTITION BY COALESCE(session_id, '')
			            ORDER BY received_at DESC, rowid DESC
			          ) AS rn
			   FROM events
			   WHERE kind = 'usage.snapshot' AND workflow_id = ?${own.and}
			 ) t
			 WHERE t.rn = 1
			 ORDER BY t.received_at DESC`,
		)
		.all(...when.params, workflowId, ...own.params);
	const rules = listPricingRules();
	const fallbackAgent = latestWorkflowAgents([workflowId], ownerUserId).get(workflowId) ?? null;
	const sessions = rows.map((r) => {
		const data = parseJson(r.data);
		const usage = normalizeUsageSnapshot(data);
		const agent = snapshotAgent(data) ?? r.agentWhenTaken ?? fallbackAgent;
		const priced = priceSession(rules, { agent, at: r.receivedAt, usage });
		// `costUsd` is the PRICED figure: it replaces the hub's raw value, which
		// only survives through priceSession (source "hub").
		const session = { sessionId: r.sessionId ?? null, receivedAt: r.receivedAt, agent, ...usage, costUsd: priced.costUsd, costSource: priced.source };
		if (data.standalone !== true) return session;
		return { ...session, standalone: true, stepId: typeof data.step_id === "string" ? data.step_id : null };
	});
	const total = sumCosts(sessions);
	return {
		inputTokens: sessions.reduce((n, s) => n + s.inputTokens, 0),
		outputTokens: sessions.reduce((n, s) => n + s.outputTokens, 0),
		costUsd: total.costUsd,
		unpricedSessions: total.unpricedSessions,
		sessions: sessions.filter((s) => !s.standalone),
		standaloneSessions: sessions.filter((s) => s.standalone),
	};
}

/** Tolerant JSON.parse for stored event payloads. */
function parseJson(text) {
	try {
		return JSON.parse(text ?? "{}") ?? {};
	} catch {
		return {};
	}
}

/** The agent a snapshot names itself, when the hub sends one (a blank name is none). */
function snapshotAgent(data) {
	return typeof data?.agent === "string" && data.agent.trim() !== "" ? data.agent : null;
}

/**
 * The clock of a row for the agent reads: the hub's own time (created_at), never later than the
 * receipt, so an event dated in the future cannot outrank a change that came after it. `alias`
 * qualifies the columns inside a join or a correlated subquery.
 */
function takenAtSql(alias = "") {
	const p = alias ? `${alias}.` : "";
	return `MIN(COALESCE(${p}created_at, ${p}received_at), ${p}received_at)`;
}

/**
 * The agent a snapshot that names none (a hub from before) belongs to: the agent of the newest naming
 * event of its workflow taken at or before the snapshot itself, so a change applied after the
 * conversation does not reprice it (contract S3). Null when no naming event came first; the caller
 * then uses the workflow's current agent. `row` is the alias of the snapshot row and `takenAt` the SQL
 * of its clock. The owner's scope is bound in front of the caller's own parameters (`params`).
 */
function agentWhenTaken(row, takenAt, ownerUserId) {
	const own = ownerScope(ownerUserId, "n");
	const named = "json_extract(n.data, '$.agent')";
	return {
		sql: `CASE WHEN NOT (typeof(json_extract(${row}.data, '$.agent')) = 'text' AND trim(json_extract(${row}.data, '$.agent')) <> '') THEN (
		        SELECT ${named} FROM events n
		        WHERE n.workflow_id = ${row}.workflow_id AND n.kind IN ${AGENT_NAMING_KINDS}
		          AND ${named} IS NOT NULL AND typeof(${named}) = 'text' AND trim(${named}) <> ''
		          AND ${takenAtSql("n")} <= ${takenAt}${own.and}
		        ORDER BY ${takenAtSql("n")} DESC, n.rowid DESC
		        LIMIT 1
		      ) END`,
		params: own.params,
	};
}

// --- The agent of a workflow (contract S1, S3, S4) ---------------------------------
//
// A hub reports a workflow's agent in `workflow.created`, `workflow.updated` and
// `workflow.plan` (the key `agent`, or `recovery_agent` for the Failure recovery's own).
// The newest of those that names one is the workflow's agent. Any other event that
// names an agent, except a standalone step's, fills it in only when none of those does,
// as a hub from before needs. The usage of an earlier conversation can arrive after a
// change, so it decides the agent only for a workflow that has no naming event.
//
// "Newest" is the hub's own clock (created_at), never later than the receipt
// (takenAtSql), and the receipt for a hub that sends none. A hub sends in batches
// and can deliver an old batch late (a retry), so the order of arrival is not the
// order of the change.

/** The kinds that name a workflow's agent (contract A1). */
const AGENT_NAMING_KINDS = "('workflow.created', 'workflow.updated', 'workflow.plan')";

/**
 * The two partial indexes these reads are forced onto (`INDEXED BY`, as the per-kind read in
 * workflowAggregates is). Each holds only the naming rows that carry the key, so a plan
 * snapshot that never named an agent is not visited for one. Their conditions are the ones
 * the WHERE clauses below repeat.
 */
const AGENT_INDEX = "idx_events_agent_naming";
const RECOVERY_AGENT_INDEX = "idx_events_recovery_naming";

/**
 * The newest naming row of each workflow. `from` is the partial index the rows come from,
 * `where` keeps the rows that name the field, `value(t)` reads the field of the alias t, and
 * the rank is `NEWEST_FIRST` (the hub's clock, then the receipt, then the insert order). The
 * rank reads no JSON: the field is read for the winning row alone, since a plan snapshot is
 * large and carries the recovery key on every plan.
 */
const NEWEST_NAMING = {
	/** The agent the newest naming event gives (A1). */
	agent: {
		from: AGENT_INDEX,
		where: `kind IN ${AGENT_NAMING_KINDS} AND json_extract(data, '$.agent') IS NOT NULL AND typeof(json_extract(data, '$.agent')) = 'text' AND trim(json_extract(data, '$.agent')) <> ''`,
		value: (t) => `json_extract(${t}.data, '$.agent')`,
	},
	/** The Failure recovery's agent the newest naming event carries (A3); null = the workflow's own agent. */
	recovery: {
		from: RECOVERY_AGENT_INDEX,
		where: `kind IN ${AGENT_NAMING_KINDS} AND json_type(data, '$.recovery_agent') IS NOT NULL`,
		value: (t) => `json_extract(${t}.data, '$.recovery_agent')`,
	},
};
const NEWEST_FIRST = `${takenAtSql()} DESC, rowid DESC`;

/** The SQL of one newest-naming read over `idCount` workflow ids, in `scope` (an owner's rows, or none). */
function newestNamingSql(idCount, scope, spec) {
	const marks = Array.from({ length: idCount }, () => "?").join(",");
	return `SELECT e.workflow_id AS wf, ${spec.value("e")} AS v
		FROM events e
		JOIN (
		  SELECT rid FROM (
		    SELECT rowid AS rid, ROW_NUMBER() OVER (PARTITION BY workflow_id ORDER BY ${NEWEST_FIRST}) AS rn
		    FROM events INDEXED BY ${spec.from}
		    WHERE ${spec.where} AND workflow_id IN (${marks})${scope.and}
		  ) WHERE rn = 1
		) w ON e.rowid = w.rid`;
}

/**
 * The fallback of S1, for ONE workflow: the agent of its newest event that names one, of any
 * kind except a standalone step's. Walked newest first, so it stops at the first such event
 * (the usage of its conversation, usually), as the list always has.
 */
function otherAgentSql(scope) {
	return `SELECT json_extract(data, '$.agent') AS v FROM events
		WHERE workflow_id = ? AND instr(data, 'agent') > 0 AND typeof(json_extract(data, '$.agent')) = 'text'
		  AND ${notStandalone()}${scope.and}
		ORDER BY received_at DESC, rowid DESC LIMIT 1`;
}

/**
 * The text of the agent queries, for the tests that read their query plans: the same SQL
 * the reads run, with one workflow id bound.
 */
export function workflowAgentSql(ownerUserId = null) {
	const scope = ownerScope(ownerUserId);
	return {
		agent: newestNamingSql(1, scope, NEWEST_NAMING.agent),
		other: otherAgentSql(scope),
		recovery: newestNamingSql(1, scope, NEWEST_NAMING.recovery),
		/** The agent a snapshot without one takes, over a probe row aliased t (workflow_id, data, takenAt). */
		whenTaken: agentWhenTaken("t", "t.takenAt", ownerUserId).sql,
		params: scope.params,
	};
}

/**
 * The newest naming row's value of each workflow in `workflowIds` (the ids with one only), in
 * chunks so the bound parameters stay under SQLite's limit. `scope` is the owner's rows
 * (`ownerScope`), the unowned rows, or every row.
 */
function newestNamingPerWorkflow(workflowIds, scope, spec) {
	const out = new Map();
	for (let i = 0; i < workflowIds.length; i += 500) {
		const chunk = workflowIds.slice(i, i + 500);
		const rows = open().prepare(newestNamingSql(chunk.length, scope, spec)).all(...chunk, ...scope.params);
		for (const r of rows) out.set(r.wf, r.v);
	}
	return out;
}

/** A read's owner scope: the owner's rows, the unowned rows (a client with no owner), or every row. */
function scopeOf(ownerUserId, unowned = false) {
	return unowned ? { and: " AND owner_user_id IS NULL", params: [] } : ownerScope(ownerUserId);
}

/**
 * The agent of each workflow in `workflowIds` (the RUNNER, not the LLM), as a Map of workflow
 * id → agent, for the ids that have one. The rule is the one above: the newest naming event
 * first, the other events only for a workflow with none.
 */
function latestWorkflowAgents(workflowIds, ownerUserId = null, { unowned = false } = {}) {
	const ids = [...new Set(workflowIds.filter(Boolean))];
	const out = new Map();
	if (ids.length === 0) return out;
	const scope = scopeOf(ownerUserId, unowned);
	const named = newestNamingPerWorkflow(ids, scope, NEWEST_NAMING.agent);
	const other = open().prepare(otherAgentSql(scope));
	for (const id of ids) {
		if (named.has(id)) {
			out.set(id, named.get(id));
			continue;
		}
		const row = other.get(id, ...scope.params);
		if (row?.v != null) out.set(id, row.v);
	}
	return out;
}

/** The Failure recovery's agent of each workflow that has a naming event with the key: its id, or null (the workflow's own). */
function recoveryAgentsOf(workflowIds, ownerUserId = null) {
	const ids = [...new Set(workflowIds.filter(Boolean))];
	return newestNamingPerWorkflow(ids, ownerScope(ownerUserId), NEWEST_NAMING.recovery);
}

/** A reported agent id: a non-blank string, else null. */
const readAgentId = (value) => (typeof value === "string" && value.trim() !== "" ? value : null);

/**
 * The LAST usage.snapshot of each (workflow, session), priced. Same
 * ROW_NUMBER partition as `latestUsageTotals`: snapshots are cumulative, so
 * pricing more than the last one of a session would multiply the spend.
 * `extraWhere`/`params` scope it like the token totals do.
 */
function pricedLatestSessions(extraWhere, params, ownerUserId = null) {
	const when = agentWhenTaken("t", "t.takenAt", ownerUserId);
	const rows = open()
		.prepare(
			`SELECT t.workflow_id AS workflowId, t.session_id AS sessionId, t.data AS data, t.received_at AS receivedAt, ${when.sql} AS agentWhenTaken
			 FROM (
			   SELECT workflow_id, session_id, data, received_at, ${takenAtSql()} AS takenAt,
			          ROW_NUMBER() OVER (
			            PARTITION BY workflow_id, COALESCE(session_id, '')
			            ORDER BY received_at DESC, rowid DESC
			          ) AS rn
			   FROM events
			   ${extraWhere}
			 ) t
			 WHERE t.rn = 1`,
		)
		.all(...when.params, ...params);
	const rules = listPricingRules();
	const agents = latestWorkflowAgents([...new Set(rows.map((r) => r.workflowId).filter(Boolean))], ownerUserId);
	return rows.map((r) => {
		const data = parseJson(r.data);
		const usage = normalizeUsageSnapshot(data);
		const agent = snapshotAgent(data) ?? r.agentWhenTaken ?? agents.get(r.workflowId) ?? null;
		return { workflowId: r.workflowId, sessionId: r.sessionId ?? null, receivedAt: r.receivedAt, standalone: data.standalone === true, agent, usage, priced: priceSession(rules, { agent, at: r.receivedAt, usage }) };
	});
}

/**
 * (agent, model) pairs that reported usage and match no pricing rule, most
 * sessions first — the list the operator fills the price table from.
 */
export function unpricedUsage(ownerUserId = null) {
	const groups = new Map();
	for (const s of pricedLatestSessions("WHERE kind = 'usage.snapshot'", [], ownerUserId)) {
		if (s.priced.source !== "unpriced") continue;
		const key = `${s.agent ?? ""}\u0000${s.usage.model ?? ""}`;
		const g = groups.get(key) ?? { agent: s.agent, model: s.usage.model, sessions: 0, inputTokens: 0, outputTokens: 0 };
		g.sessions++;
		g.inputTokens += s.usage.inputTokens;
		g.outputTokens += s.usage.outputTokens;
		groups.set(key, g);
	}
	return [...groups.values()].sort((a, b) => b.sessions - a.sessions || String(a.agent).localeCompare(String(b.agent)));
}

/**
 * Per-workflow cost, same counting rule as `usageByWorkflow`. `partial` marks
 * a lower bound: some, but not all, sessions had no tariff.
 */
function costByWorkflow(workflowIds, ownerUserId = null) {
	if (workflowIds.length === 0) return new Map();
	const own = ownerScope(ownerUserId);
	const sessions = pricedLatestSessions(
		`WHERE kind = 'usage.snapshot' AND workflow_id IN (${workflowIds.map(() => "?").join(",")})${own.and}`,
		[...workflowIds, ...own.params],
		ownerUserId,
	);
	const byWf = new Map();
	for (const s of sessions) {
		if (!byWf.has(s.workflowId)) byWf.set(s.workflowId, []);
		byWf.get(s.workflowId).push(s.priced);
	}
	return new Map(
		[...byWf].map(([wf, list]) => {
			const t = sumCosts(list);
			return [wf, { costUsd: t.costUsd, costPartial: t.costUsd != null && t.unpricedSessions > 0 }];
		}),
	);
}

// --- Pricing rules (storage) -------------------------------------------------

const PRICING_COLUMNS = `id, agent, model, input_per_mtok AS inputPerMtok, output_per_mtok AS outputPerMtok,
	cache_read_per_mtok AS cacheReadPerMtok, cache_write_per_mtok AS cacheWritePerMtok,
	effective_from AS effectiveFrom, created_at AS createdAt, updated_at AS updatedAt`;

function duplicateRuleError(err) {
	if (/UNIQUE constraint failed/i.test(String(err?.message))) {
		const e = new Error("A pricing rule for this agent, model and effective date already exists");
		e.statusCode = 409;
		e.code = "duplicate_rule";
		return e;
	}
	return err;
}

export function listPricingRules() {
	return open().prepare(`SELECT ${PRICING_COLUMNS} FROM pricing_rules ORDER BY agent, model, effective_from`).all();
}

export function getPricingRule(id) {
	return open().prepare(`SELECT ${PRICING_COLUMNS} FROM pricing_rules WHERE id = ?`).get(id) ?? null;
}

function ruleParams(r) {
	return [
		r.agent ?? "*",
		r.model ?? "*",
		r.inputPerMtok,
		r.outputPerMtok,
		r.cacheReadPerMtok ?? null,
		r.cacheWritePerMtok ?? null,
		r.effectiveFrom ?? "",
	];
}

export function createPricingRule(rule) {
	const now = new Date().toISOString();
	try {
		const info = open()
			.prepare(
				`INSERT INTO pricing_rules (agent, model, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, effective_from, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(...ruleParams(rule), now, now);
		return getPricingRule(Number(info.lastInsertRowid));
	} catch (err) {
		throw duplicateRuleError(err);
	}
}

/** Returns the updated rule, or null when `id` does not exist. */
export function updatePricingRule(id, rule) {
	try {
		const info = open()
			.prepare(
				`UPDATE pricing_rules SET agent = ?, model = ?, input_per_mtok = ?, output_per_mtok = ?,
				        cache_read_per_mtok = ?, cache_write_per_mtok = ?, effective_from = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(...ruleParams(rule), new Date().toISOString(), id);
		return info.changes ? getPricingRule(id) : null;
	} catch (err) {
		throw duplicateRuleError(err);
	}
}

export function deletePricingRule(id) {
	return open().prepare("DELETE FROM pricing_rules WHERE id = ?").run(id).changes > 0;
}

/**
 * Bulk load. `replace` swaps the whole table in ONE transaction (a bad row
 * leaves the old table intact); `merge` upserts on (agent, model,
 * effective_from). Returns the number of rules written.
 */
export function importPricingRules(rules, mode = "merge") {
	const d = open();
	const now = new Date().toISOString();
	d.exec("BEGIN IMMEDIATE");
	try {
		if (mode === "replace") d.exec("DELETE FROM pricing_rules");
		const upsert = d.prepare(
			`INSERT INTO pricing_rules (agent, model, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, effective_from, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(agent, model, effective_from) DO UPDATE SET
			   input_per_mtok = excluded.input_per_mtok, output_per_mtok = excluded.output_per_mtok,
			   cache_read_per_mtok = excluded.cache_read_per_mtok, cache_write_per_mtok = excluded.cache_write_per_mtok,
			   updated_at = excluded.updated_at`,
		);
		for (const r of rules) upsert.run(...ruleParams(r), now, now);
		d.exec("COMMIT");
		return rules.length;
	} catch (err) {
		d.exec("ROLLBACK");
		throw duplicateRuleError(err);
	}
}

/**
 * The history the estimator works from: workflows that are COMPLETED and have
 * at least one priced session. Unfinished runs would drag the estimate down
 * (their spend is still growing) and fully unpriced ones have no cost to learn
 * from. Per workflow:
 *  - `totalCostUsd` = sum over sessions of the priced LAST snapshot (the same
 *    rule as every other cost figure; unpriced sessions add nothing);
 *  - `stepCosts` = per-step deltas between consecutive snapshots of a session
 *    (see `stepCostDeltas`), because each step close emits a cumulative snapshot;
 *  - `agent` is the agent its main conversation ran (contract S3) and `model` the
 *    model of its own conversation's most recent session that reported one;
 *  - `templateId` is `remote_workflows.template_id` joined on `local_id`.
 */
export function estimateHistory(ownerUserId = null) {
	const rows = workflowAggregates({ ownerUserId, withTargets: false, withQuota: false });
	const done = rows.filter((r) => r.status === "completed" && r.costUsd != null);
	if (done.length === 0) return [];
	const ids = done.map((r) => r.workflowId);
	const marks = ids.map(() => "?").join(",");
	const own = ownerScope(ownerUserId);
	const latest = pricedLatestSessions(
		`WHERE kind = 'usage.snapshot' AND workflow_id IN (${marks})${own.and}`,
		[...ids, ...own.params],
		ownerUserId,
	);
	const when = agentWhenTaken("events", takenAtSql("events"), ownerUserId);
	const all = open()
		.prepare(
			`SELECT workflow_id AS workflowId, COALESCE(session_id, '') AS sessionId, data, received_at AS receivedAt, ${when.sql} AS agentWhenTaken
			 FROM events
			 WHERE kind = 'usage.snapshot' AND workflow_id IN (${marks})${own.and}
			 ORDER BY received_at ASC, rowid ASC`,
		)
		.all(...when.params, ...ids, ...own.params);
	const links = new Map(
		open()
			.prepare(`SELECT local_id AS localId, template_id AS templateId FROM remote_workflows WHERE local_id IN (${marks})`)
			.all(...ids)
			.map((r) => [r.localId, r.templateId]),
	);
	const rules = listPricingRules();
	const agents = latestWorkflowAgents(ids, ownerUserId);
	const costsBySession = new Map();
	// The agents that ran each workflow's main conversation (not a standalone step's), from its usage.
	const mainAgents = new Map();
	for (const r of all) {
		const data = parseJson(r.data);
		const usage = normalizeUsageSnapshot(data);
		const agent = snapshotAgent(data) ?? r.agentWhenTaken ?? agents.get(r.workflowId) ?? null;
		if (data.standalone !== true && agent) {
			if (!mainAgents.has(r.workflowId)) mainAgents.set(r.workflowId, new Set());
			mainAgents.get(r.workflowId).add(agent);
		}
		const { costUsd } = priceSession(rules, { agent, at: r.receivedAt, usage });
		if (costUsd == null) continue;
		const key = `${r.workflowId}\u0000${r.sessionId}`;
		if (!costsBySession.has(key)) costsBySession.set(key, []);
		costsBySession.get(key).push(costUsd);
	}
	// The whole cost of a workflow goes to one agent, so a workflow whose main conversation
	// two agents worked on is left out (contract S3). One whose agent changed before anything
	// ran has one agent in its conversation and counts; so does one with standalone steps on
	// another agent, whose cost is in the total as before.
	return done
		.filter((r) => (mainAgents.get(r.workflowId)?.size ?? 0) <= 1)
		.map((r) => {
			const sessions = latest.filter((s) => s.workflowId === r.workflowId);
			const model = sessions.filter((s) => !s.standalone).sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt))).find((s) => s.usage.model)?.usage.model ?? null;
			const stepCosts = [...costsBySession]
				.filter(([key]) => key.startsWith(`${r.workflowId}\u0000`))
				.flatMap(([, costs]) => stepCostDeltas(costs));
			// The agent of the conversation that ran; the workflow's current agent when no conversation ran yet.
			const [conversationAgent = null] = mainAgents.get(r.workflowId) ?? [];
			return {
				workflowId: r.workflowId,
				agent: conversationAgent ?? r.agent ?? agents.get(r.workflowId) ?? null,
				model,
				templateId: links.get(r.workflowId) ?? null,
				steps: r.stepsTotal,
				totalCostUsd: sumCosts(sessions.map((s) => s.priced)).costUsd,
				stepCosts,
			};
		});
}

/** Per-workflow token totals, same counting rule as `latestUsageTotals`. */
function usageByWorkflow(workflowIds, ownerUserId = null) {
	if (workflowIds.length === 0) return new Map();
	const own = ownerScope(ownerUserId);
	const rows = open()
		.prepare(
			`SELECT t.workflow_id AS wf,
			        COALESCE(SUM(t.input), 0)  AS input,
			        COALESCE(SUM(t.output), 0) AS output
			 FROM (
			   SELECT workflow_id,
			          ${INPUT_TOKENS_SQL} AS input,
			          COALESCE(json_extract(data, '$.output_tokens'), 0) AS output,
			          ROW_NUMBER() OVER (
			            PARTITION BY workflow_id, COALESCE(session_id, '')
			            ORDER BY received_at DESC, rowid DESC
			          ) AS rn
			   FROM events
			   WHERE kind = 'usage.snapshot'
			     AND workflow_id IN (${workflowIds.map(() => "?").join(",")})${own.and}
			 ) t
			 WHERE t.rn = 1
			 GROUP BY t.workflow_id`,
		)
		.all(...workflowIds, ...own.params);
	return new Map(rows.map((r) => [r.wf, { input: r.input, output: r.output }]));
}

/**
 * The kinds the list's identity fields are read from. name and recovery_model come
 * from `workflow.created` / `workflow.updated`, and the status from
 * `workflow.status_changed`, as before. agent, sandbox and image are read from every
 * kind that carries them (as before), so a value that only a step event reports
 * still shows. Standalone steps never supply the workflow's agent.
 */
const CREATED_KINDS = "('workflow.created', 'workflow.updated')";

/**
 * Per-workflow readers for the list's metadata: each returns the NEWEST value of
 * one field, or null. Each reader is a prepared statement that is run per
 * workflow, so a page of 25 costs 25 lookups per field rather than a correlated
 * subquery per matching workflow.
 */
function workflowMetadataReader(d, ownerUserId) {
	const readers = {};
	const define = (field, alias, select, cond = "1") => {
		const scope = ownerScope(ownerUserId, alias);
		const stmt = d.prepare(
			`SELECT ${select} AS v FROM events ${alias}
			 WHERE ${alias}.workflow_id = ? AND ${cond}${scope.and}
			 ORDER BY ${alias}.received_at DESC, ${alias}.rowid DESC LIMIT 1`,
		);
		readers[field] = (workflowId) => stmt.get(workflowId, ...scope.params)?.v ?? null;
	};
	define("name", "c", "json_extract(c.data, '$.name')", `c.kind IN ${CREATED_KINDS} AND json_extract(c.data, '$.name') IS NOT NULL`);
	// The agent is not read here: latestWorkflowAgents resolves a page's agents in one pass (contract S1).
	define("sandbox", "b", "json_extract(b.data, '$.sandbox')", `json_extract(b.data, '$.sandbox') IS NOT NULL`);
	define("image", "i", "json_extract(i.data, '$.image')", `json_extract(i.data, '$.image') IS NOT NULL`);
	define("statusTo", "s", "json_extract(s.data, '$.to')", `s.kind = 'workflow.status_changed' AND json_extract(s.data, '$.to') IS NOT NULL`);
	define("instanceId", "l", "l.instance_id");
	define("recoveryModel", "m", "json_extract(m.data, '$.recovery_model')", `m.kind IN ${CREATED_KINDS} AND json_type(m.data, '$.recovery_model') IS NOT NULL`);
	define("recoveryEffort", "e", "json_extract(e.data, '$.recovery_effort')", `e.kind IN ${CREATED_KINDS} AND json_type(e.data, '$.recovery_effort') IS NOT NULL`);
	// The Target link, in one lookup: the hub sends target_id and milestone_id together.
	// json_type, like recovery_model: the newest event that carries the key wins even
	// when it says null, which is how a hub reports an unlinked workflow.
	{
		const scope = ownerScope(ownerUserId, "t");
		const stmt = d.prepare(
			`SELECT json_extract(t.data, '$.target_id') AS targetId, json_extract(t.data, '$.milestone_id') AS milestoneId FROM events t
			 WHERE t.workflow_id = ? AND t.kind IN ${CREATED_KINDS} AND json_type(t.data, '$.target_id') IS NOT NULL${scope.and}
			 ORDER BY t.received_at DESC, t.rowid DESC LIMIT 1`,
		);
		readers.targetLink = (workflowId) => {
			const row = stmt.get(workflowId, ...scope.params);
			return { targetId: row?.targetId ?? null, milestoneId: row?.milestoneId ?? null };
		};
	}
	return readers;
}

/** A number that is finite, else null. */
const numberOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The harnesses a quota wait can come from (contract row K3, milestone 6). Anything else is unknown. */
const QUOTA_HARNESSES = new Set(["claude", "codex", "copilot"]);

/**
 * A quota wait as the dashboard API carries it (contract row S6): camelCase, or null
 * when there is no wait. `data` is the snake_case payload of S1 (`workflow.quota_wait`)
 * or of S2 (a plan's `quota_wait`); `state: "cleared"` and a null payload both mean none.
 *
 * `harness` and `effectiveThreshold` (contract row K3) are read from the payload's
 * `harness` and `effective_threshold` (the hub also sends `effectiveThreshold`, with the
 * same value, which is read when the snake_case one is missing). A hub that predates them
 * sends neither: both are null (unknown). They are never guessed from `threshold_percent`
 * or from the runner.
 */
export function quotaWaitView(data) {
	if (!data || typeof data !== "object" || data.state === "cleared") return null;
	const operation = data.operation && typeof data.operation === "object" ? data.operation : {};
	const windows = Array.isArray(data.blocking_windows) ? data.blocking_windows : [];
	return {
		runner: textOrNull(data.runner),
		model: textOrNull(data.model),
		stepId: textOrNull(data.step_id),
		operation: {
			kind: textOrNull(operation.kind),
			phase: textOrNull(operation.phase),
			manual: operation.manual === true,
			branch: textOrNull(operation.branch),
		},
		reason: textOrNull(data.reason),
		thresholdPercent: numberOrNull(data.threshold_percent),
		harness: QUOTA_HARNESSES.has(data.harness) ? data.harness : null,
		effectiveThreshold: numberOrNull(data.effective_threshold ?? data.effectiveThreshold),
		blockingWindows: windows
			.filter((w) => w && typeof w === "object")
			.map((w) => ({
				kind: textOrNull(w.kind),
				scope: textOrNull(w.scope),
				usedPercent: numberOrNull(w.used_percent),
				resetsAt: textOrNull(w.resets_at),
			})),
		since: textOrNull(data.since),
		nextCheckAt: textOrNull(data.next_check_at),
		lastCheckAt: textOrNull(data.last_check_at),
		checks: numberOrNull(data.checks) ?? 0,
		pausedByOperator: data.paused_by_operator === true,
	};
}

/**
 * The effective status of a remote workflow (contract rows S6–S8; docs/quota-wait.md, "The status"),
 * derived on read and never stored. `storedStatus` is the status the hub's sync events set, and the hub
 * sends none for a status it sets inside a sync command (start, pause), so a remote workflow can keep
 * `pending` through its wait. While its `quotaWait` (the S6 view) is set and its stored status is not
 * `deleting`, the status is `paused` when the operator paused the wait, otherwise `quota_wait`. Every other
 * case reads the stored status. The status takes no outcome from a command: a recheck's answer counts only
 * through the wait it carries (`quotaWait`, see quotaWaitReader), so the status still follows the wait.
 */
export function effectiveRemoteStatus(storedStatus, quotaWait) {
	if (!quotaWait || storedStatus === "deleting") return storedStatus;
	return quotaWait.pausedByOperator === true ? "paused" : "quota_wait";
}

/** A stored JSON text as a value, or undefined when it does not parse. */
function parseStoredJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * A per-workflow reader of the quota wait (contract row S6). It is the NEWER of three
 * things: the latest `workflow.quota_wait` event (S1), the latest `workflow.plan` whose
 * payload has a `quota_wait` key (S2), and the newest `workflow.quota_recheck` answer of
 * the workflow that still holds a wait (K2: its `result.quota_wait`, a waiting wait with the
 * hub's own check time; see the answer's query below). A plan from a hub that predates the
 * field has no key and does not count. A clear is the hub's own event or a plan with
 * `null`, never a recheck answer. Rows with the same time go by rowid, so the later one
 * wins. Owner scope as in the other readers; the answer's client is the one of the owner.
 *
 * Each side is one indexed lookup on (workflow_id, kind, received_at). The plan side
 * tests the key in SQL (json_type) and returns only that field, so no plan is parsed
 * in JavaScript. A plan with steps deletes its workflow's older plans (insertEvent), so
 * the history it walks is short: the newest plan, plus any plans without steps.
 */
function quotaWaitReader(d, ownerUserId, { unowned = false } = {}) {
	// `unowned`: only the rows of no owner, for a client that has none (a registration from
	// before device links). A null `ownerUserId` alone reads every owner's rows.
	const scope = (alias) => (unowned ? { and: ` AND ${alias}.owner_user_id IS NULL`, params: [] } : ownerScope(ownerUserId, alias));
	const ev = scope("e");
	const pl = scope("p");
	const cl = scope("cl");
	// The time an event happened (the hub's clock), or its receipt when it has none. A delayed copy of an
	// older event must not outrank a newer one, so the event time decides which is newer; the row order
	// breaks a tie. The instance (when given) is the one that reports the row: another instance's wait for
	// the same workflow id is not this workflow's.
	const newestEvent = d.prepare(
		`SELECT e.data AS data, COALESCE(e.created_at, e.received_at) AS at, e.rowid AS rid FROM events e
		 WHERE e.kind = 'workflow.quota_wait' AND e.workflow_id = ?${ev.and} AND (? IS NULL OR e.instance_id = ?)
		 ORDER BY COALESCE(e.created_at, e.received_at) DESC, e.rowid DESC LIMIT 1`,
	);
	const newestPlan = d.prepare(
		`SELECT json_type(p.data, '$.quota_wait') AS type, json_extract(p.data, '$.quota_wait') AS wait,
		        COALESCE(p.created_at, p.received_at) AS at, p.rowid AS rid
		 FROM events p
		 WHERE p.kind = 'workflow.plan' AND p.workflow_id = ? AND json_type(p.data, '$.quota_wait') IS NOT NULL${pl.and}
		   AND (? IS NULL OR p.instance_id = ?)
		 ORDER BY COALESCE(p.created_at, p.received_at) DESC, p.rowid DESC LIMIT 1`,
	);
	// The newest recheck answer (K2) of the workflow that still holds a wait: a command of a client of the owner,
	// whose remote workflow is linked to the hub workflow id (`local_id`), and whose `result.quota_wait` is a wait
	// that is not cleared AND carries the hub's own check time (`last_check_at`, the hub's clock). Only that counts.
	// A resumed answer (`quota_wait: null`) and an answer with no check time carry no hub time, and the server's
	// ack time is its own clock, so neither may outrank the hub's events and plans: the hub reports a clear as
	// its own event, and a plan with `null`. When an instance is given, only a client on its device counts.
	const newestRecheck = d.prepare(
		`SELECT c.result_json AS result,
		        json_extract(c.result_json, '$.quota_wait.last_check_at') AS at,
		        c.rowid AS rid
		 FROM commands c
		 JOIN remote_workflows rw ON rw.id = c.remote_id
		 JOIN clients cl ON cl.id = c.client_id
		 WHERE rw.local_id = ? AND c.type = 'workflow.quota_recheck' AND c.result_json IS NOT NULL${cl.and}
		   AND json_type(c.result_json, '$.quota_wait') = 'object'
		   AND json_type(c.result_json, '$.quota_wait.last_check_at') = 'text'
		   AND json_extract(c.result_json, '$.quota_wait.state') IS NOT 'cleared'
		   AND (? IS NULL OR cl.device_id = (SELECT i.device_id FROM instances i WHERE i.instance_id = ?))
		 ORDER BY json_extract(c.result_json, '$.quota_wait.last_check_at') DESC, c.rowid DESC
		 LIMIT 1`,
	);
	return (workflowId, instanceId = null) => {
		const candidates = [];
		const event = newestEvent.get(workflowId, ...ev.params, instanceId, instanceId);
		if (event) {
			const data = parseStoredJson(event.data);
			if (data !== undefined) candidates.push({ at: event.at, rid: event.rid, data });
		}
		const plan = newestPlan.get(workflowId, ...pl.params, instanceId, instanceId);
		if (plan) {
			// json_extract returns an object as its JSON text, and a JSON null as SQL NULL.
			const data = plan.type === "null" ? null : parseStoredJson(plan.wait);
			if (data !== undefined) candidates.push({ at: plan.at, rid: plan.rid, data });
		}
		const answer = newestRecheck.get(workflowId, ...cl.params, instanceId, instanceId);
		if (answer) {
			// The query keeps only a waiting `quota_wait` with the hub's check time, timed by that check time.
			const outcome = parseStoredJson(answer.result);
			if (outcome && typeof outcome.quota_wait === "object" && outcome.quota_wait !== null) {
				candidates.push({ at: answer.at, rid: answer.rid, data: outcome.quota_wait });
			}
		}
		let newest = null;
		for (const c of candidates) {
			if (!newest || c.at > newest.at || (c.at === newest.at && c.rid > newest.rid)) newest = c;
		}
		return newest ? quotaWaitView(newest.data) : null;
	};
}

/**
 * The quota wait of each remote workflow in `rows` (contract row S6), keyed by the remote
 * workflow's `id`. A remote workflow belongs to its client's owner (`clients.owner_user_id`),
 * so its wait is read in that owner's scope, and a client with no owner reads the unowned
 * rows only. The lookup is by the hub's workflow id (`local_id`); a remote workflow with no
 * `local_id` yet has no wait. One clients lookup per page, one reader per owner.
 */
export function remoteQuotaWaits(rows) {
	const out = new Map();
	const live = rows.filter((r) => r && r.localId);
	if (live.length === 0) return out;
	const d = open();
	const owners = clientOwnersOf(live.map((r) => r.clientId));
	// Keyed by the owner, `null` for an unowned client (or one not found, which reads the same way).
	const readers = new Map();
	for (const r of live) {
		const owner = owners.get(r.clientId) ?? null;
		if (!readers.has(owner)) {
			readers.set(owner, owner === null ? quotaWaitReader(d, null, { unowned: true }) : quotaWaitReader(d, owner));
		}
		out.set(r.id, readers.get(owner)(r.localId));
	}
	return out;
}

/** The owner of each client id (`clients.owner_user_id`), one lookup per chunk. A client not found has no entry. */
function clientOwnersOf(clientIds) {
	const ids = [...new Set(clientIds.filter(Boolean))];
	const owners = new Map();
	for (let i = 0; i < ids.length; i += 500) {
		const chunk = ids.slice(i, i + 500);
		const found = open()
			.prepare(`SELECT id, owner_user_id AS ownerUserId FROM clients WHERE id IN (${chunk.map(() => "?").join(",")})`)
			.all(...chunk);
		for (const c of found) owners.set(c.id, c.ownerUserId ?? null);
	}
	return owners;
}

/**
 * The agent each remote workflow's hub reports (contract S2): the agent its local workflow's
 * newest naming event gives, read in the owner's scope like the quota wait. Keyed by the remote
 * workflow's `id`. A remote workflow with no `local_id`, or whose hub has reported no agent, has
 * no entry: it keeps the agent it was created with.
 */
function remoteReportedAgents(rows) {
	const out = new Map();
	const live = rows.filter((r) => r && r.localId);
	if (live.length === 0) return out;
	const owners = clientOwnersOf(live.map((r) => r.clientId));
	const byOwner = new Map(); // owner (null = an unowned client) → its remote rows
	for (const r of live) {
		const owner = owners.get(r.clientId) ?? null;
		if (!byOwner.has(owner)) byOwner.set(owner, []);
		byOwner.get(owner).push(r);
	}
	for (const [owner, group] of byOwner) {
		const agents = latestWorkflowAgents(group.map((r) => r.localId), owner, { unowned: owner === null });
		for (const r of group) if (agents.has(r.localId)) out.set(r.id, agents.get(r.localId));
	}
	return out;
}

/** The remote workflows with the agent their hub reports in place of the stored one (contract S2). */
function withReportedAgents(rows) {
	const reported = remoteReportedAgents(rows);
	return rows.map((r) => (reported.has(r.id) ? { ...r, agent: reported.get(r.id) } : r));
}

/** Reporting-user name of each instance id, one lookup for a whole page of rows. */
function instanceUsers(instanceIds) {
	const ids = [...new Set(instanceIds.filter(Boolean))];
	if (ids.length === 0) return new Map();
	return new Map(
		open()
			.prepare(`SELECT instance_id, ${INSTANCE_USER_SQL} AS name FROM instances WHERE instance_id IN (${ids.map(() => "?").join(",")})`)
			.all(...ids)
			.map((r) => [r.instance_id, r.name]),
	);
}

/**
 * One aggregate row per workflow_id over the events matching the identity/date
 * filters. Counts, first/last activity and token sums honour those filters —
 * they answer "what happened in this range". The name, the owning instance
 * and the derived status resolve from the workflow's FULL history instead, so
 * narrowing the range can never blank a workflow's identity or misread a run
 * that started before it.
 *
 * Rows are ordered newest activity first, with workflow_id as a tiebreaker.
 * That second key is not cosmetic: workflows ingested in the same flush share a
 * received_at, and `ORDER BY lastActivityAt DESC` alone leaves their relative
 * order undefined — which under LIMIT/OFFSET means a row could be repeated on
 * one page and skipped on the next. The tiebreaker makes the order total, so
 * paging through the list is guaranteed to visit every workflow exactly once.
 */
function workflowAggregates({
	instanceId = null,
	user = null,
	agent = null,
	sandbox = null,
	from = null,
	to = null,
	workflowId = null,
	workflowIds = null,
	ownerUserId = null,
	limit = null,
	offset = 0,
	// The Target link and its name (targetId, milestoneId, target). Off where nobody reads
	// them (the estimator's history, a Target's own workflows): no link lookup per row and
	// no Target snapshot read.
	withTargets = true,
	// The quota wait (`quotaWait`, contract row S6). Off where nobody reads it: the
	// estimator's history, and the Targets' spend and waiting checks, which need only the status.
	withQuota = true,
} = {}) {
	const d = open();
	const ev = eventFilterWhere({ instanceId, user, agent, sandbox, from, to, workflowId, workflowIds, ownerUserId });
	const and = (extra) => (ev.where ? `${ev.where} AND ${extra}` : `WHERE ${extra}`);
	// Phase 2 restricts to a chunk of the page's ids, which are already within
	// `workflowIds`: binding that whole list again for every chunk would be wasted work.
	const evChunk = workflowIds ? eventFilterWhere({ instanceId, user, agent, sandbox, from, to, workflowId, ownerUserId }) : ev;
	const andChunk = (extra) => (evChunk.where ? `${evChunk.where} AND ${extra}` : `WHERE ${extra}`);
	const own = ownerScope(ownerUserId);
	const page = limit == null ? "" : `LIMIT ${Number(limit)} OFFSET ${Number(offset) || 0}`;
	// Phase 1 — the page of workflow ids, newest activity first. Only the ordering
	// key (last activity) is computed for every matching workflow: it is what the
	// page is cut from. Nothing else is computed until the page is known.
	const pageRows = d
		.prepare(
			`SELECT e.workflow_id AS workflowId, MAX(e.received_at) AS lastActivityAt
			 FROM events e
			 ${and("e.workflow_id IS NOT NULL")}
			 GROUP BY e.workflow_id
			 ORDER BY lastActivityAt DESC, e.workflow_id DESC
			 ${page}`,
		)
		.all(...ev.params);
	// Phase 2 — the remaining per-workflow columns, for the page's ids only. Chunked,
	// so an unpaged call stays under SQLite's bound-parameter limit.
	const columns = new Map();
	const pageIds = pageRows.map((r) => r.workflowId);
	for (let i = 0; i < pageIds.length; i += 500) {
		const chunk = pageIds.slice(i, i + 500);
		const marks = chunk.map(() => "?").join(",");
		const grouped = d
			.prepare(
				`SELECT e.workflow_id AS workflowId,
				        MIN(e.received_at) AS firstSeenAt,
				        SUM(e.kind = 'step.added')   AS stepsAdded,
				        SUM(e.kind = 'step.started') AS stepsStarted,
				        SUM(e.kind = 'step.done')    AS stepsDone,
				        SUM(e.kind = 'step.failed')  AS stepsFailed,
				        MAX(CASE WHEN e.kind LIKE 'step.%' THEN CAST(json_extract(e.data, '$.order_index') AS INTEGER) END) AS maxOrder
				 FROM events e
				 ${andChunk(`e.workflow_id IN (${marks})`)}
				 GROUP BY e.workflow_id`,
			)
			.all(...evChunk.params, ...chunk);
		for (const r of grouped) columns.set(r.workflowId, r);
	}
	// Phase 3 — the metadata of the page's rows, one index lookup per field.
	const read = workflowMetadataReader(d, ownerUserId);
	const agents = latestWorkflowAgents(pageIds, ownerUserId);
	const recoveryAgents = recoveryAgentsOf(pageIds, ownerUserId);
	const rows = pageRows.map((r) => ({
		...r,
		...columns.get(r.workflowId),
		name: read.name(r.workflowId),
		agent: agents.get(r.workflowId) ?? null,
		sandbox: read.sandbox(r.workflowId),
		image: read.image(r.workflowId),
		statusTo: read.statusTo(r.workflowId),
		instanceId: read.instanceId(r.workflowId),
		recoveryModel: read.recoveryModel(r.workflowId),
		recoveryEffort: read.recoveryEffort(r.workflowId),
		...(withTargets ? read.targetLink(r.workflowId) : { targetId: null, milestoneId: null }),
	}));

	// Status: the NEWEST signal wins. An explicit terminal transition
	// (workflow.status_changed) settles the workflow — unless a step started
	// AFTER it and is still unsettled (the hub drives manual per-step runs that
	// flip the workflow completed→running without a new status_changed, so an
	// old terminal event must not mask live work). Symmetrically, a step ADDED
	// after a terminal transition reopens the workflow — the hub flips it back
	// to draft in addStep, so a pending step newer than the last 'completed'
	// reads 'draft' here even if that status_changed event was lost (e.g. a hub
	// restart mid-run). With no terminal transition at all, any in-flight step
	// reads 'running', else 'draft'.
	const statusAt = new Map(); // workflowId → received_at of latest status_changed
	{
		const sc = d
			.prepare(
				`SELECT workflow_id AS wf, MAX(received_at) AS at
				 FROM events WHERE kind = 'workflow.status_changed' AND workflow_id IN (${rows.map(() => "?").join(",") || "NULL"})${own.and}
				 GROUP BY workflow_id`,
			)
			.all(...rows.map((r) => r.workflowId), ...own.params);
		for (const r of sc) statusAt.set(r.wf, r.at);
	}
	const running = new Set();
	const reopened = new Set(); // terminal status + a newer pending step → draft
	const TERMINAL = new Set(["completed", "failed", "cancelled"]);
	const latest = new Map(); // workflowId → Map(stepId → {kind, at})
	if (rows.length > 0) {
		const life = d
			.prepare(
				`SELECT workflow_id AS wf, COALESCE(json_extract(data, '$.step_id'), id) AS sid, kind, received_at AS at
				 FROM events
				 WHERE kind IN ('step.added', 'step.started', 'step.waiting', 'step.done', 'step.failed')
				   AND workflow_id IN (${rows.map(() => "?").join(",")})${own.and}
				 ORDER BY received_at ASC, rowid ASC`,
			)
			.all(...rows.map((r) => r.workflowId), ...own.params);
		for (const r of life) {
			let perStep = latest.get(r.wf);
			if (!perStep) latest.set(r.wf, (perStep = new Map()));
			// Ascending received_at/rowid (rowid breaks the same-flush timestamp
			// ties): the last write per step IS the latest.
			perStep.set(r.sid, { kind: r.kind, at: r.at });
		}
		for (const [wf, perStep] of latest) {
			const row = rows.find((r) => r.workflowId === wf);
			const changedAt = statusAt.get(wf) ?? "";
			for (const { kind, at } of perStep.values()) {
				if (kind === "step.started" && at > changedAt) {
					running.add(wf);
					break;
				}
				// step.added as a step's LATEST lifecycle row means "planned, never
				// ran" — pending work the terminal badge would otherwise hide.
				if (kind === "step.added" && at > changedAt && row && TERMINAL.has(row.statusTo)) reopened.add(wf);
			}
		}
	}

	const users = instanceUsers(rows.map((r) => r.instanceId));
	const targets = withTargets ? latestTargetSnapshots(ownerUserId, rows.map((r) => r.targetId)) : new Map();
	const plans = latestPlans(rows.map((r) => r.workflowId), ownerUserId);
	const usage = usageByWorkflow(rows.map((r) => r.workflowId), ownerUserId);
	const costs = costByWorkflow(rows.map((r) => r.workflowId), ownerUserId);
	const readQuotaWait = withQuota ? quotaWaitReader(d, ownerUserId) : null;

	return rows.map((r) => {
		const plan = plans.get(r.workflowId) ?? null;
		const planSteps = planTaskSteps(plan);
		// Counting from the per-step LATEST lifecycle event, not from raw event
		// totals. A step that failed and was then re-run successfully is one done
		// step, not one done and one failed — summing `kind = 'step.failed'` rows
		// made an old, superseded failure permanent on the dashboard. Same reason
		// the plan length can't be a count of `step.started`: retries re-start the
		// same step, and that inflated the progress bar's denominator for good.
		const perStep = latest.get(r.workflowId) ?? new Map();
		const settled = { done: 0, failed: 0 };
		for (const { kind } of perStep.values()) {
			if (kind === "step.done") settled.done++;
			else if (kind === "step.failed") settled.failed++;
		}
		const stepsDone = planSteps ? planSteps.filter((s) => s.status === "done").length : settled.done;
		const stepsFailed = planSteps ? planSteps.filter((s) => s.status === "failed").length : settled.failed;
		return {
			workflowId: r.workflowId,
			name: plan?.name ?? r.name ?? r.workflowId.slice(0, 8),
			user: users.get(r.instanceId) || null,
			instanceId: r.instanceId,
			agent: r.agent ?? null,
			sandbox: r.sandbox ?? null,
			image: r.image ?? null,
			firstSeenAt: r.firstSeenAt,
			lastActivityAt: r.lastActivityAt,
			stepsAdded: r.stepsAdded,
			stepsStarted: r.stepsStarted,
			stepsDone,
			stepsFailed,
			// The plan size the progress bar divides by. A snapshot answers it
			// outright. Without one: distinct step ids seen in lifecycle events, and
			// any step's order_index pins the length from below (order 4 ⇒ at least
			// 5 steps), which covers a pending step that hasn't run yet.
			stepsTotal: planSteps
				? planSteps.length
				: Math.max(r.stepsAdded, (r.maxOrder ?? -1) + 1, perStep.size, stepsDone + stepsFailed),
			tokens: usage.get(r.workflowId) ?? { input: 0, output: 0 },
			costUsd: costs.get(r.workflowId)?.costUsd ?? null,
			costPartial: costs.get(r.workflowId)?.costPartial ?? false,
			// The snapshot is the present tense and wins outright: the hub emits it
			// after the status transition it reflects, so it is never staler.
			status: plan
				? plan.status
				: running.has(r.workflowId)
					? "running"
					: reopened.has(r.workflowId)
						? "draft"
						: (r.statusTo ?? "draft"),
			/** Whether this row's shape came from a snapshot — the canvas needs one. */
			hasPlan: !!planSteps,
			// Waiting for quota (S6): the wait the workflow is held by, or null.
			// The wait of the instance the list is for (or the row's own instance when unfiltered).
			quotaWait: readQuotaWait ? readQuotaWait(r.workflowId, instanceId ?? r.instanceId) : null,
			// The model Failure recovery runs with (null = the CLI default, or a hub
			// from before it). The snapshot is the present tense; else the latest
			// workflow.created / workflow.updated that carried the key.
			recoveryModel: readRecoveryModel(plan && "recovery_model" in plan ? plan.recovery_model : r.recoveryModel),
			// The same for the effort: the snapshot's when it has the key, else the newest event's.
			recoveryEffort: readRecoveryEffort(plan && "recovery_effort" in plan ? plan.recovery_effort : r.recoveryEffort),
			// The Failure recovery's own agent (contract S4): an id, or null = the workflow's agent. The key is
			// absent when no event of the workflow ever carried it (a hub from before A3), so the answer omits it.
			...(recoveryAgents.has(r.workflowId) ? { recoveryAgent: readAgentId(recoveryAgents.get(r.workflowId)) } : {}),
			// The Target milestone the workflow is in, as its hub last said (null = none, or
			// a hub from before Targets), and how to name it. `target` is null when this
			// server holds no snapshot of it (removed, or not reported yet).
			targetId: r.targetId,
			milestoneId: r.milestoneId,
			target: targetReference(targets.get(r.targetId), r.milestoneId),
		};
	});
}

/** How many workflows the identity/date filters match, for the pager's "of N". */
export function countWorkflows({ instanceId = null, user = null, agent = null, sandbox = null, from = null, to = null, ownerUserId = null } = {}) {
	const ev = eventFilterWhere({ instanceId, user, agent, sandbox, from, to, ownerUserId });
	const where = ev.where ? `${ev.where} AND workflow_id IS NOT NULL` : "WHERE workflow_id IS NOT NULL";
	return open()
		.prepare(`SELECT COUNT(DISTINCT workflow_id) AS total FROM events ${where}`)
		.get(...ev.params).total;
}

/**
 * One page of the workflow list for the dashboard, newest activity first.
 * Honours the identity/date filters only — narrowing by event kind or by
 * workflow would filter the list itself away, so those two are deliberately
 * ignored here.
 *
 * `total` is the unpaged match count: the pager needs to say "of 1,347" without
 * fetching 1,347 rows, which is the whole point of paging this list.
 */
export function listWorkflows({
	instanceId = null,
	user = null,
	agent = null,
	sandbox = null,
	from = null,
	to = null,
	ownerUserId = null,
	limit = null,
	offset = 0,
} = {}) {
	const filters = { instanceId, user, agent, sandbox, from, to, ownerUserId };
	return {
		workflows: workflowAggregates({ ...filters, limit, offset }),
		total: countWorkflows(filters),
		limit,
		offset,
	};
}

/**
 * Just the id+name of every matching workflow, for the filter bar's dropdown.
 *
 * The dropdown has to keep offering workflows that are not on the current page,
 * so it cannot read from the paged list. This query skips the whole per-row fold
 * (plans, usage, lifecycle) and stays cheap even with thousands of rows.
 */
export function listWorkflowNames({ instanceId = null, user = null, agent = null, sandbox = null, from = null, to = null, ownerUserId = null, limit = 1000 } = {}) {
	const d = open();
	const ev = eventFilterWhere({ instanceId, user, agent, sandbox, from, to, ownerUserId });
	const where = ev.where ? `${ev.where} AND e.workflow_id IS NOT NULL` : "WHERE e.workflow_id IS NOT NULL";
	// The page of ids first; names are read for those rows only, as in workflowAggregates.
	const ids = d
		.prepare(
			`SELECT e.workflow_id AS workflowId, MAX(e.received_at) AS lastActivityAt
			 FROM events e
			 ${where}
			 GROUP BY e.workflow_id
			 ORDER BY lastActivityAt DESC, e.workflow_id DESC
			 LIMIT ${Number(limit)}`,
		)
		.all(...ev.params);
	const read = workflowMetadataReader(d, ownerUserId);
	// Every workflow object carries its quota wait (contract row S6), the names list included.
	const readQuotaWait = quotaWaitReader(d, ownerUserId);
	return ids.map((r) => ({
		workflowId: r.workflowId,
		name: read.name(r.workflowId) ?? r.workflowId.slice(0, 8),
		quotaWait: readQuotaWait(r.workflowId, instanceId ?? read.instanceId(r.workflowId)),
	}));
}

/**
 * The workflow-centric detail: the step list, the workflow's summary row (full
 * history), and its recent events.
 *
 * The step list comes from the newest `workflow.plan` snapshot when there is
 * one, because that is the only source that describes the workflow as it IS —
 * including the steps that have never run, the ones that were edited or
 * reordered after the fact, the hub-owned context step, and the flags the
 * canvas draws from (subagent, acceptance criteria, retry budget, selection).
 *
 * The event fold still runs, and still supplies what a snapshot structurally
 * cannot: how long each step took, and what its judge said. The two are merged
 * per step id — plan for shape and state, events for history.
 *
 * With no snapshot (a hub too old to send one) the fold is the whole answer,
 * exactly as before: the latest step.added per step_id carries the plan; the
 * latest lifecycle event carries the run state.
 */
/** Fold sticky-note events into per-step note lists (latest state wins). */
/** Note author: only "agent" is kept; missing or invalid values mean "operator". */
export function normalizeNoteSource(value) {
	return value === "agent" ? "agent" : "operator";
}

function foldStepNotes(workflowId, ownerUserId = null) {
	const own = ownerScope(ownerUserId);
	const rows = open()
		.prepare(
			`SELECT kind, data, created_at AS createdAt
			 FROM events
			 WHERE workflow_id = ?
			   AND kind IN ('step.note.added', 'step.note.modified', 'step.note.deleted')${own.and}
			 ORDER BY received_at ASC, rowid ASC`,
		)
		.all(workflowId, ...own.params);
	/** stepId → noteId → note */
	const byStep = new Map();
	for (const r of rows) {
		let data;
		try {
			data = JSON.parse(r.data ?? "{}");
		} catch {
			continue;
		}
		const stepId = typeof data.step_id === "string" ? data.step_id : null;
		const noteId = typeof data.note_id === "string" ? data.note_id : null;
		if (!stepId || !noteId) continue;
		let notes = byStep.get(stepId);
		if (!notes) {
			notes = new Map();
			byStep.set(stepId, notes);
		}
		if (r.kind === "step.note.deleted") {
			notes.delete(noteId);
			continue;
		}
		const theme = data.theme === "warning" || data.theme === "success" ? data.theme : "neutral";
		let content = typeof data.content === "string" ? data.content : null;
		if (!content && typeof data.content_len === "number") {
			content = `(${data.content_len} characters — reported before note text was included)`;
		}
		const source = normalizeNoteSource(data.source);
		const createdAt = notes.get(noteId)?.createdAt ?? r.createdAt;
		notes.set(noteId, { id: noteId, theme, content: content ?? "", source, createdAt, updatedAt: r.createdAt });
	}
	const out = new Map();
	for (const [stepId, notes] of byStep) {
		out.set(
			stepId,
			[...notes.values()].filter((n) => n.content !== ""),
		);
	}
	for (const [stepId, derived] of recoveryTraceNotes(workflowId, own)) {
		const reported = out.get(stepId) ?? [];
		// A hub that reports its own "Recovery…" notes as note events wins: the
		// derived trace is only the fallback, so the two never show twice.
		if (reported.some((n) => n.content.startsWith("Recovery"))) continue;
		out.set(stepId, [...reported, ...derived]);
	}
	return out;
}

/** Splits a `step.recovery` `changes` string ("step 1 x: a → b; step 2 y: c → d") into its lines. */
export function splitRecoveryChanges(changes) {
	if (typeof changes !== "string" || changes.trim() === "") return [];
	return changes
		.split(/;\s+(?=step \d+ )/)
		.map((line) => line.trim())
		.filter((line) => line !== "");
}

/**
 * The recovery trace of each step, rebuilt from its `step.recovery` events.
 *
 * The hub writes a "Recovery: <field>: <before> → <after>" note on the step for
 * every plan change, but it does not report those notes as `step.note.*` events.
 * The same lines ride in the events' `changes`, so the server shows them as
 * read-only agent notes: one "Recovery:" note with the change lines and the
 * reason, then the relaunch (or give-up) note, in event order.
 */
function recoveryTraceNotes(workflowId, own) {
	const rows = open()
		.prepare(
			`SELECT id, data, created_at AS createdAt
			 FROM events
			 WHERE workflow_id = ? AND kind = 'step.recovery'${own.and}
			 ORDER BY received_at ASC, created_at ASC, rowid ASC`,
		)
		.all(workflowId, ...own.params);
	/** stepId → derived notes */
	const byStep = new Map();
	for (const r of rows) {
		let data;
		try {
			data = JSON.parse(r.data ?? "{}");
		} catch {
			continue;
		}
		const stepId = typeof data.step_id === "string" ? data.step_id : null;
		if (!stepId) continue;
		const reason = typeof data.reason === "string" ? data.reason.trim() : "";
		const note = (suffix, theme, content) => ({
			id: `recovery:${r.id}:${suffix}`,
			theme,
			content,
			source: "agent",
			createdAt: r.createdAt,
			updatedAt: r.createdAt,
		});
		// "step 1 description: a → b" on step 1 reads "Recovery: description: a → b",
		// like the hub's note; a line about another step keeps its "step N".
		const ownN = typeof data.order_index === "number" ? data.order_index + 1 : null;
		const changeLines = (changes) =>
			splitRecoveryChanges(changes).map((line) => {
				const m = /^step (\d+) (.*)$/s.exec(line);
				return `Recovery: ${m && ownN !== null && Number(m[1]) === ownN ? m[2] : line}`;
			});
		const notes = [];
		if (data.action === "relaunched") {
			const lines = changeLines(data.changes);
			if (lines.length > 0) notes.push(note("changes", "neutral", `${lines.join("\n")}${reason ? `\nReason: ${reason}` : ""}`));
			const summary = typeof data.summary === "string" && data.summary.trim() ? data.summary.trim() : "relaunched by the recovery";
			notes.push(note("relaunched", "success", `Recovery relaunched the workflow: ${summary}`));
		} else if (data.action === "gave_up") {
			const changes = changeLines(data.changes);
			if (changes.length > 0) notes.push(note("changes", "neutral", `${changes.join("\n")}${reason ? `\nReason: ${reason}` : ""}`));
			notes.push(note("gave_up", "warning", `Recovery gave up: ${reason || "no reason given"}`));
		}
		if (notes.length === 0) continue;
		byStep.set(stepId, [...(byStep.get(stepId) ?? []), ...notes]);
	}
	return byStep;
}

export function workflowDetail(workflowId, { ownerUserId } = {}) {
	const d = open();
	const summary = workflowAggregates({ workflowId, ownerUserId })[0];
	if (!summary) return null;
	const own = ownerScope(ownerUserId);
	const rows = d
		.prepare(
			`SELECT kind, data, created_at AS createdAt
			 FROM events
			 WHERE workflow_id = ?
			   AND kind IN ('step.added', 'step.started', 'step.waiting', 'step.done', 'step.failed', 'step.judged', 'step.recovery')${own.and}
			 ORDER BY received_at ASC, rowid ASC`,
		)
		.all(workflowId, ...own.params);

	const steps = new Map(); // stepId → accumulator, in first-seen order
	for (const r of rows) {
		let data;
		try {
			data = JSON.parse(r.data ?? "{}");
		} catch {
			continue;
		}
		const stepId = typeof data.step_id === "string" ? data.step_id : null;
		if (!stepId) continue;
		let acc = steps.get(stepId);
		if (!acc) {
			acc = {
				stepId,
				kind: "task",
				pipelineId: null,
				pipelineName: null,
				orderIndex: null,
				description: null,
				status: "pending",
				phase: "exec",
				statusAt: null,
				durationMs: null,
				retryCount: null,
				maxRetries: null,
				startedAt: null,
				finishedAt: null,
				judged: null,
				manualReview: false,
				hasAcceptanceCriteria: false,
				acceptanceCriteria: null,
				useSubagent: true,
				selected: true,
				// Failure recovery, with the step defaults an older hub implies.
				recoverOnFailure: false,
				maxRecoveries: 1,
				recoveryCount: 0,
				seq: steps.size,
			};
			steps.set(stepId, acc);
		}
		if (typeof data.order_index === "number") acc.orderIndex = data.order_index;
		if (typeof data.max_retries === "number") acc.maxRetries = data.max_retries;
		// `use_subagent` has always ridden along in step.started and was simply
		// never read — the canvas needs it to know whether to draw the box.
		if (typeof data.use_subagent === "boolean") acc.useSubagent = data.use_subagent;
		// A command step names its pipeline on every step event; that is what marks it.
		if (typeof data.pipeline_id === "string" && data.pipeline_id) {
			acc.kind = "command";
			acc.pipelineId = data.pipeline_id;
			acc.useSubagent = false;
		}
		// A standalone step says so when it starts. Its settings ride only in the plan.
		if (data.standalone === true) {
			acc.kind = "standalone";
			acc.useSubagent = false;
		}
		// The pipeline's name as the hub knows it: the only name for a hub-local
		// pipeline, which is not in this server's catalog. An older hub sends none.
		if (typeof data.pipeline_name === "string" && data.pipeline_name.trim()) acc.pipelineName = data.pipeline_name.trim();
		// Rows arrive oldest-first, so each kind overwrites what it knows and the
		// latest event of that kind wins.
		if (r.kind === "step.added") {
			if (typeof data.description === "string") acc.description = data.description;
			acc.manualReview = data.manual_review === true;
			acc.hasAcceptanceCriteria = data.has_acceptance_criteria === true;
		} else if (r.kind === "step.started") {
			acc.status = "running";
			// Which job is in flight: exec, or the judge evaluating the result. This
			// is what lights the judge circle instead of the card.
			// A command step's branch agent (on_success / on_failure) is its own phase too.
			acc.phase = STEP_PHASES.has(data.phase) ? data.phase : "exec";
			acc.statusAt = r.createdAt;
			if (typeof data.acceptance_criteria === "string" && data.acceptance_criteria) {
				acc.acceptanceCriteria = data.acceptance_criteria;
				acc.hasAcceptanceCriteria = true;
			}
		} else if (r.kind === "step.waiting") {
			// The manual-review gate: the run finished, a human has to sign it off.
			acc.status = "waiting";
			acc.statusAt = r.createdAt;
			acc.manualReview = true;
		} else if (r.kind === "step.done" || r.kind === "step.failed") {
			acc.status = r.kind === "step.done" ? "done" : "failed";
			acc.statusAt = r.createdAt;
			if (typeof data.duration_ms === "number") acc.durationMs = data.duration_ms;
			if (typeof data.retry_count === "number") acc.retryCount = data.retry_count;
			// started/finished timestamps ride at the top level or inside the
			// §7.3 error object, depending on the kind.
			if (typeof data.started_at === "string") acc.startedAt = data.started_at;
			if (typeof data.finished_at === "string") acc.finishedAt = data.finished_at;
			if (data.error && typeof data.error === "object") {
				if (typeof data.error.started_at === "string") acc.startedAt = data.error.started_at;
				if (typeof data.error.finished_at === "string") acc.finishedAt = data.error.finished_at;
			}
		} else if (r.kind === "step.recovery") {
			// Only a step with the toggle on is ever recovered, and each event carries
			// the budget and how much of it is used.
			acc.recoverOnFailure = true;
			if (typeof data.recovery_count === "number") acc.recoveryCount = data.recovery_count;
			if (typeof data.max_recoveries === "number") acc.maxRecoveries = data.max_recoveries;
		} else if (r.kind === "step.judged") {
			acc.judged = data.ok === true ? "pass" : "fail";
			if (typeof data.acceptance_criteria === "string" && data.acceptance_criteria) {
				acc.acceptanceCriteria = data.acceptance_criteria;
				acc.hasAcceptanceCriteria = true;
			}
		}
	}

	// The pipeline a command step runs, named for the card: its name in this server's
	// catalog when the id is there, else the name the hub reported, else null. The id
	// is never the name (the card keeps it in a tooltip), so a hub that echoes the id
	// as its name is ignored too.
	const pipelineRef = (id, reportedName) => {
		if (!id) return null;
		const named = [getPipeline(id)?.name, reportedName].find((c) => typeof c === "string" && c.trim() !== "" && c !== id);
		return { id, name: named ?? null };
	};
	// `pipelineName` stays on these until the final mapping below: the plan snapshot
	// reads it as its fallback.
	const folded = [...steps.values()]
		.sort((a, b) => (a.orderIndex ?? Number.MAX_SAFE_INTEGER) - (b.orderIndex ?? Number.MAX_SAFE_INTEGER) || a.seq - b.seq)
		.map(({ seq, ...step }) => ({ ...step, pipeline: pipelineRef(step.pipelineId, step.pipelineName) }));

	const plan = latestPlans([workflowId], ownerUserId).get(workflowId) ?? null;
	const byId = new Map(folded.map((s) => [s.stepId, s]));
	// Plan for shape and present state; fold for the history a snapshot can't
	// carry (durations, the judge's verdict, when the status last moved).
	const orderedSteps = plan
		? plan.steps
				.filter((s) => s && typeof s.step_id === "string")
				.map((s) => {
					const past = byId.get(s.step_id) ?? {};
					const pipelineId = typeof s.pipeline_id === "string" && s.pipeline_id ? s.pipeline_id : (past.pipelineId ?? null);
					// The name the hub reports with the snapshot, else the one the step events reported.
					const pipelineName = typeof s.pipeline_name === "string" && s.pipeline_name.trim() ? s.pipeline_name.trim() : (past.pipelineName ?? null);
					const standalone = s.kind === "standalone";
					const command = !standalone && (s.kind === "command" || pipelineId !== null);
					return {
						stepId: s.step_id,
						kind: s.kind === "context" || standalone ? s.kind : command ? "command" : "task",
						// A standalone step's own settings, null = inherited. No other step has them.
						...(standalone ? standaloneSettingsFromWire(s) : {}),
						pipelineId: command ? pipelineId : null,
						pipeline: command ? pipelineRef(pipelineId, pipelineName) : null,
						orderIndex: typeof s.order_index === "number" ? s.order_index : null,
						description: s.description ?? past.description ?? null,
						status: s.status ?? "pending",
						phase: STEP_PHASES.has(s.phase) ? s.phase : "exec",
						statusAt: past.statusAt ?? null,
						durationMs: past.durationMs ?? null,
						retryAt: typeof s.retry_at === "string" && s.retry_at ? s.retry_at : null,
						retryCount: typeof s.retry_count === "number" ? s.retry_count : (past.retryCount ?? null),
						maxRetries: typeof s.max_retries === "number" ? s.max_retries : (past.maxRetries ?? null),
						startedAt: s.started_at ?? past.startedAt ?? null,
						finishedAt: s.finished_at ?? past.finishedAt ?? null,
						judged: past.judged ?? null,
						manualReview: s.manual_review === true,
						hasAcceptanceCriteria: !!s.acceptance_criteria,
						acceptanceCriteria: s.acceptance_criteria ?? null,
						useSubagent: command || standalone ? false : s.use_subagent !== false,
						manualRun: s.manual_run === true,
						selected: s.selected === true,
						// A command step's branch agents (the hub's docs/pipelines.md,
						// "Branch agents"). Absent from an older hub's plan: no agents drawn.
						onSuccessTask: command && typeof s.on_success_task === "string" && s.on_success_task ? s.on_success_task : null,
						onFailureTask: command && typeof s.on_failure_task === "string" && s.on_failure_task ? s.on_failure_task : null,
						branchFailed: command && s.branch_failed === true,
						// Failure recovery (the hub's planStep). Absent from an older hub's
						// plan: the step defaults, off with a budget of one, none used.
						recoverOnFailure: s.recover_on_failure === true,
						maxRecoveries: typeof s.max_recoveries === "number" ? s.max_recoveries : (past.maxRecoveries ?? 1),
						recoveryCount: typeof s.recovery_count === "number" ? s.recovery_count : (past.recoveryCount ?? 0),
					};
				})
				.sort((a, b) => (a.orderIndex ?? Number.MAX_SAFE_INTEGER) - (b.orderIndex ?? Number.MAX_SAFE_INTEGER))
		: folded;

	const notesByStep = foldStepNotes(workflowId, ownerUserId);
	// The folded step's raw `pipelineName` is not part of the API: `pipeline` carries the name.
	const stepsWithNotes = orderedSteps.map(({ pipelineName: _reported, ...s }) => ({
		...s,
		notes: notesByStep.get(s.stepId) ?? [],
	}));

	return {
		workflow: summary,
		steps: stepsWithNotes,
		// The per-session readout the operator's own client prints. The tokens on
		// `summary` are the same spend rolled into two numbers; this is what lets
		// the two be compared line for line.
		usage: workflowUsage(workflowId, ownerUserId),
		events: recentEvents({ workflowId, limit: 50, ownerUserId }),
	};
}


// --- Targets (docs/targets.md) -----------------------------------------------
//
// A hub reports a Target as a `target.snapshot`, the whole Target as it is now, so
// there is no table for it: the newest snapshot IS the Target. What its workflows did
// and cost comes from their own events, through workflowAggregates, so a Target's
// numbers are the sum of the rows Activity shows. Everything here is read-only.

/** Newest log entries a Target's detail carries. */
const TARGET_LOG_LIMIT = 200;

/** A reported string, else "" — and a reported id, else null. */
const text = (value) => (typeof value === "string" ? value : "");
const textOrNull = (value) => text(value) || null;

/** One stored `target.snapshot` row in the API's shape, tolerating missing fields; null when it names no Target. */
function readTargetSnapshot(row) {
	const data = parseJson(row.data);
	const targetId = targetIdOf(data);
	if (!targetId) return null;
	const status = text(data.status) || "draft";
	const plannerPaused = data.planner_paused === true;
	const milestones = (Array.isArray(data.milestones) ? data.milestones : [])
		.filter((m) => m && typeof m === "object")
		.map((m, index) => ({
			milestoneId: textOrNull(m.milestone_id),
			position: typeof m.position === "number" ? m.position : index + 1,
			title: text(m.title),
			status: text(m.status) || "planned",
			createdBy: textOrNull(m.created_by),
			release:
				m.release && typeof m.release === "object"
					? { version: textOrNull(m.release.version), tag: textOrNull(m.release.tag), createdAt: textOrNull(m.release.created_at) }
					: null,
			workflowIds: Array.isArray(m.workflow_ids) ? [...new Set(m.workflow_ids.filter(textOrNull))] : [],
		}))
		.sort((a, b) => a.position - b.position);
	return {
		targetId,
		name: text(data.name) || targetId.slice(0, 8),
		instanceId: row.instanceId,
		// Internal (never in a response): whose snapshot this is, so the log is read from the same sender.
		ownerUserId: row.ownerUserId ?? null,
		reportedAt: row.at,
		status,
		displayStatus: status === "active" && plannerPaused ? "paused" : status,
		plannerPaused,
		goal: text(data.goal),
		doneCriteria: text(data.done_criteria),
		plannerWorkflowId: textOrNull(data.planner_workflow_id),
		releaseTagPattern: text(data.release_tag_pattern),
		milestones,
	};
}

/**
 * The newest snapshot of each Target in the scope, or only of `targetIds`. The ingest
 * check keeps a Target to one owner (docs/targets.md, "Ownership"), so this normally
 * has one candidate per Target. Without an owner scope a linked hub's snapshot still
 * beats one with no owner, however new.
 */
function latestTargetSnapshots(ownerUserId = null, targetIds = null) {
	const own = ownerScope(ownerUserId);
	const newestFirst = (extra) =>
		open().prepare(
			`SELECT data, instance_id AS instanceId, owner_user_id AS ownerUserId, received_at AS at FROM events
			 WHERE kind = 'target.snapshot'${extra}${own.and}
			 ORDER BY owner_user_id IS NULL, received_at DESC, rowid DESC`,
		);
	let rows;
	if (targetIds === null) rows = newestFirst("").all(...own.params);
	else {
		const ids = [...new Set(targetIds.filter(Boolean))];
		if (ids.length === 0) return new Map();
		const one = newestFirst(" AND json_extract(data, '$.target_id') = ?");
		rows = ids.map((id) => one.get(id, ...own.params)).filter(Boolean);
	}
	const out = new Map();
	for (const row of rows) {
		const snapshot = readTargetSnapshot(row);
		if (snapshot && !out.has(snapshot.targetId)) out.set(snapshot.targetId, snapshot);
	}
	return out;
}

/** How a workflow row names its Target and milestone: `{ name, position, title }`, or null. */
function targetReference(snapshot, milestoneId) {
	if (!snapshot) return null;
	const milestone = snapshot.milestones.find((m) => m.milestoneId === milestoneId);
	return { name: snapshot.name, position: milestone?.position ?? null, title: milestone?.title ?? null };
}

/**
 * The aggregate row of every workflow these Targets name (milestone workflows and planners), by
 * id, with its quota wait (contract row S6). Used by the detail only; the list needs the spend.
 */
function targetWorkflows(snapshots, ownerUserId) {
	const workflowIds = [...new Set(snapshots.flatMap(targetWorkflowIds))];
	if (workflowIds.length === 0) return new Map();
	return new Map(workflowAggregates({ workflowIds, ownerUserId, withTargets: false }).map((w) => [w.workflowId, w]));
}

/**
 * Only what the list adds up for these workflows: tokens, cost and last activity, from
 * the same functions workflowAggregates uses, so the sums still equal Activity's rows.
 * The list covers every Target ever reported, so it skips the status, steps, plans and
 * per-workflow metadata lookups that only the detail shows.
 */
function targetWorkflowSpend(snapshots, ownerUserId) {
	const workflowIds = [...new Set(snapshots.flatMap(targetWorkflowIds))];
	if (workflowIds.length === 0) return new Map();
	const own = ownerScope(ownerUserId);
	const out = new Map();
	for (let i = 0; i < workflowIds.length; i += 500) {
		const chunk = workflowIds.slice(i, i + 500);
		const rows = open()
			.prepare(
				`SELECT workflow_id AS workflowId, MAX(received_at) AS lastActivityAt FROM events
				 WHERE workflow_id IN (${chunk.map(() => "?").join(",")})${own.and}
				 GROUP BY workflow_id`,
			)
			.all(...chunk, ...own.params);
		for (const r of rows) out.set(r.workflowId, r);
	}
	const seen = [...out.keys()];
	const usage = usageByWorkflow(seen, ownerUserId);
	const costs = costByWorkflow(seen, ownerUserId);
	for (const [id, row] of out) {
		out.set(id, { ...row, tokens: usage.get(id) ?? { input: 0, output: 0 }, costUsd: costs.get(id)?.costUsd ?? null });
	}
	return out;
}

/** Every workflow a Target spends on, once each: its milestones' and its planner. */
function targetWorkflowIds(snapshot) {
	const ids = new Set(snapshot.milestones.flatMap((m) => m.workflowIds));
	if (snapshot.plannerWorkflowId) ids.add(snapshot.plannerWorkflowId);
	return [...ids];
}

/**
 * A milestone whose workflow waits for quota is never failed: the hub's rule
 * (deriveMilestoneStatus) counts `quota_wait` as running, so a snapshot that still says
 * `failed` reads `running` here.
 * `waiting` holds the ids of the workflows in `quota_wait`.
 */
function guardQuotaWaits(snapshot, waiting) {
	const held = (m) => m.status === "failed" && m.workflowIds.some((id) => waiting.has(id));
	if (!snapshot.milestones.some(held)) return snapshot;
	return { ...snapshot, milestones: snapshot.milestones.map((m) => (held(m) ? { ...m, status: "running" } : m)) };
}

/**
 * The ids of the workflows in `quota_wait` among those of the FAILED milestones of
 * `snapshots`: the only ones `guardQuotaWaits` can change. A list with no failed
 * milestone reads no workflow at all.
 */
function quotaWaitingWorkflowIds(snapshots, ownerUserId) {
	const ids = [...new Set(snapshots.flatMap((s) => s.milestones.filter((m) => m.status === "failed").flatMap((m) => m.workflowIds)))];
	if (ids.length === 0) return new Set();
	return new Set(
		workflowAggregates({ workflowIds: ids, ownerUserId, withTargets: false, withQuota: false })
			.filter((w) => w.status === "quota_wait")
			.map((w) => w.workflowId),
	);
}

/**
 * The fields the list and the detail share. `workflowCount` counts the milestones'
 * workflows, not the planner; the tokens and the cost include it. `estCost` is null
 * when none of them could be priced (never 0). `current` is the first milestone that
 * is neither done nor skipped, as on the hub.
 */
function targetSummary(snapshot, workflows, users) {
	const { milestones } = snapshot;
	const spent = targetWorkflowIds(snapshot).flatMap((id) => workflows.get(id) ?? []);
	const current = milestones.find((m) => m.status !== "done" && m.status !== "skipped");
	return {
		targetId: snapshot.targetId,
		name: snapshot.name,
		instanceId: snapshot.instanceId,
		user: users.get(snapshot.instanceId) || null,
		status: snapshot.status,
		displayStatus: snapshot.displayStatus,
		plannerPaused: snapshot.plannerPaused,
		milestoneCount: milestones.length,
		milestonesDone: milestones.filter((m) => m.status === "done").length,
		milestones: milestones.map(({ position, title, status }) => ({ position, title, status })),
		current: current ? { position: current.position, title: current.title } : null,
		workflowCount: new Set(milestones.flatMap((m) => m.workflowIds)).size,
		tokensIn: spent.reduce((n, w) => n + w.tokens.input, 0),
		tokensOut: spent.reduce((n, w) => n + w.tokens.output, 0),
		estCost: sumCosts(spent).costUsd,
		// The last thing that happened: a new snapshot, or an event of one of its workflows.
		lastActivity: [snapshot.reportedAt, ...spent.map((w) => w.lastActivityAt)].reduce((a, b) => (b > a ? b : a)),
	};
}

/** The Targets in the scope, newest activity first. `status` is a display status, so `paused` is one. */
export function listTargets({ status = null, ownerUserId = null } = {}) {
	const stored = [...latestTargetSnapshots(ownerUserId).values()].filter((t) => !status || t.displayStatus === status);
	const waiting = quotaWaitingWorkflowIds(stored, ownerUserId);
	const snapshots = stored.map((t) => guardQuotaWaits(t, waiting));
	const workflows = targetWorkflowSpend(snapshots, ownerUserId);
	const users = instanceUsers(snapshots.map((t) => t.instanceId));
	const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
	return snapshots
		.map((t) => targetSummary(t, workflows, users))
		.sort((a, b) => order(b.lastActivity, a.lastActivity) || order(a.targetId, b.targetId));
}

/** One Target: the list's fields, its milestones with their workflows, its planner and its log. Null when unknown. */
export function targetDetail(targetId, { ownerUserId = null } = {}) {
	const stored = latestTargetSnapshots(ownerUserId, [targetId]).get(targetId);
	if (!stored) return null;
	const workflows = targetWorkflows([stored], ownerUserId);
	const waiting = new Set([...workflows.values()].filter((w) => w.status === "quota_wait").map((w) => w.workflowId));
	const snapshot = guardQuotaWaits(stored, waiting);
	// A linked workflow that has reported nothing (or is out of the scope) keeps its place, with a null status.
	const spend = (w) => ({ tokensIn: w?.tokens.input ?? 0, tokensOut: w?.tokens.output ?? 0, estCost: w?.costUsd ?? null });
	const workflow = (workflowId) => {
		const w = workflows.get(workflowId);
		return {
			workflowId,
			name: w?.name ?? workflowId.slice(0, 8),
			status: w?.status ?? null,
			steps: { done: w?.stepsDone ?? 0, total: w?.stepsTotal ?? 0 },
			// The wait holding the workflow (contract row S6), or null.
			quotaWait: w?.quotaWait ?? null,
			...spend(w),
		};
	};
	const plannerRow = workflows.get(snapshot.plannerWorkflowId);
	// The log of the sender the snapshot came from. In a scope that is the scope's owner;
	// without one, the snapshot's owner plus the unowned entries from before its hub was
	// linked, or, for an unowned Target, the instance that reports it.
	const sender =
		ownerUserId != null
			? ownerScope(ownerUserId)
			: snapshot.ownerUserId != null
				? { and: " AND (owner_user_id = ? OR owner_user_id IS NULL)", params: [snapshot.ownerUserId] }
				: { and: " AND owner_user_id IS NULL AND instance_id = ?", params: [snapshot.instanceId] };
	const log = open()
		.prepare(
			`SELECT data, COALESCE(json_extract(data, '$.created_at'), created_at, received_at) AS at FROM events
			 WHERE kind = 'target.log' AND json_extract(data, '$.target_id') = ?${sender.and}
			 ORDER BY at DESC, rowid DESC LIMIT ${TARGET_LOG_LIMIT}`,
		)
		.all(targetId, ...sender.params)
		.map((r) => {
			const data = parseJson(r.data);
			return { kind: textOrNull(data.kind), milestoneId: textOrNull(data.milestone_id), message: text(data.message), createdAt: r.at };
		});
	return {
		...targetSummary(snapshot, workflows, instanceUsers([snapshot.instanceId])),
		goal: snapshot.goal,
		doneCriteria: snapshot.doneCriteria,
		plannerWorkflowId: snapshot.plannerWorkflowId,
		releaseTagPattern: snapshot.releaseTagPattern,
		planner: snapshot.plannerWorkflowId
			? {
					workflowId: snapshot.plannerWorkflowId,
					name: plannerRow?.name ?? snapshot.plannerWorkflowId.slice(0, 8),
					agent: plannerRow?.agent ?? null,
					status: plannerRow?.status ?? null,
					quotaWait: plannerRow?.quotaWait ?? null,
					estCost: plannerRow?.costUsd ?? null,
				}
			: null,
		milestones: snapshot.milestones.map(({ workflowIds, ...milestone }) => ({ ...milestone, workflows: workflowIds.map(workflow) })),
		log,
	};
}

/** The phases a step can be in on the wire: its work, its judge, or a command step's branch agent. */
const STEP_PHASES = new Set(["exec", "judge", "on_success", "on_failure"]);

// --- Remote sync layer (docs/remote-sync.md) --------------------------------

function rowToClient(r) {
	if (!r) return null;
	let capabilities = null;
	if (r.capabilities_json) {
		try {
			capabilities = JSON.parse(r.capabilities_json);
		} catch {
			capabilities = null;
		}
	}
	return {
		id: r.id,
		name: r.name,
		tokenHash: r.token_hash,
		status: r.status,
		deviceId: r.device_id ?? null,
		ownerUserId: r.owner_user_id ?? null,
		capabilities,
		lastSeenAt: r.last_seen_at,
		createdAt: r.created_at,
	};
}

function parseRemoteSelectionJson(raw) {
	try {
		const parsed = JSON.parse(raw ?? "[]");
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function rowToRemoteWorkflow(r) {
	if (!r) return null;
	return {
		id: r.id,
		clientId: r.client_id,
		name: r.name,
		status: r.status,
		localId: r.local_id,
		conversationContext: r.conversation_context ?? null,
		sandbox: r.sandbox ?? "docker",
		stepCount: r.step_count ?? undefined,
		stepsPendingSync: r.steps_pending_sync ?? undefined,
		agent: r.agent ?? null,
		templateId: r.template_id ?? null,
		recoveryModel: r.recovery_model ?? null,
		recoveryEffort: r.recovery_effort ?? null,
		tcpSelections: normalizeCatalogTcpSelections(parseRemoteSelectionJson(r.tcp_selections)),
		resourceSelections: normalizeCatalogResourceSelections(parseRemoteSelectionJson(r.resource_selections)),
		seriesId: r.series_id ?? null,
		scheduledFor: r.scheduled_for ?? null,
		scheduleState: r.schedule_state ?? null,
		nextRunAt: r.next_run_at ?? null,
		archivedAt: r.archived_at ?? null,
		createdBy: r.created_by ?? "server",
		createdAt: r.created_at,
	};
}

function rowToRemoteStep(r) {
	if (!r) return null;
	return {
		id: r.id,
		remoteId: r.remote_id,
		stepKey: r.step_key,
		kind: r.kind ?? "task",
		// Null = inherited. Only a standalone step has them.
		...(r.kind === "standalone" ? standaloneSettingsFromWire(r) : {}),
		orderIndex: r.order_index,
		description: r.description,
		acceptanceCriteria: r.acceptance_criteria ?? null,
		manualReview: Boolean(r.manual_review),
		useSubagent: r.use_subagent !== 0,
		maxRetries: r.max_retries ?? 0,
		retryIntervalSeconds: r.retry_interval_seconds ?? 0,
		recoverOnFailure: r.recover_on_failure === 1,
		maxRecoveries: r.max_recoveries ?? 1,
		status: r.status ?? "pending",
		onClient: Boolean(r.on_client),
		runSelected: r.run_selected !== 0,
	};
}

function rowToCommand(r) {
	if (!r) return null;
	let payload = {};
	try {
		payload = JSON.parse(r.payload_json ?? "{}");
	} catch {
		payload = {};
	}
	return {
		id: r.id,
		clientId: r.client_id,
		remoteId: r.remote_id,
		type: r.type,
		payload,
		sequence: r.sequence,
		status: r.status,
		createdAt: r.created_at,
		ackedAt: r.acked_at,
		result: parseStoredObject(r.result_json),
		error: parseStoredObject(r.error_json),
	};
}

/** A stored JSON object (a command's result or error), or null when there is none or it does not parse. */
function parseStoredObject(text) {
	if (text == null) return null;
	try {
		const value = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

/** A JSON object as stored text, or null for anything that is not an object. */
function jsonObjectOrNull(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? JSON.stringify(value) : null;
}

function rowToSyncEvent(r) {
	if (!r) return null;
	let payload = {};
	try {
		payload = JSON.parse(r.payload_json ?? "{}");
	} catch {
		payload = {};
	}
	return {
		id: r.id,
		clientId: r.client_id,
		remoteId: r.remote_id,
		type: r.type,
		payload,
		receivedAt: r.received_at,
	};
}

export function getCommandById(id) {
	return rowToCommand(open().prepare("SELECT * FROM commands WHERE id = ?").get(id));
}

/** Look up a sync client by hashed bearer token. */
export function getClientByTokenHash(tokenHash) {
	return rowToClient(open().prepare("SELECT * FROM clients WHERE token_hash = ?").get(tokenHash));
}

/** Look up a sync client by id. */
export function getClientById(id) {
	return rowToClient(open().prepare("SELECT * FROM clients WHERE id = ?").get(id));
}

/** Set local_id on a remote workflow after a successful command ack. */
export function updateRemoteWorkflowLocalId({ remoteId, clientId, localId }) {
	const info = open()
		.prepare("UPDATE remote_workflows SET local_id = ? WHERE id = ? AND client_id = ?")
		.run(localId, remoteId, clientId);
	return info.changes > 0;
}

/** Insert or update a sync client row (registration / heartbeat). */
export function upsertClient({
	id,
	name = null,
	tokenHash,
	status = "active",
	capabilities = null,
	lastSeenAt = null,
	createdAt = null,
	deviceId = null,
	ownerUserId = null,
}) {
	const now = createdAt ?? new Date().toISOString();
	const capabilitiesJson = capabilities == null ? null : JSON.stringify(capabilities);
	open()
		.prepare(
			`INSERT INTO clients (id, name, token_hash, status, capabilities_json, last_seen_at, created_at, device_id, owner_user_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = COALESCE(excluded.name, clients.name),
			   token_hash = COALESCE(excluded.token_hash, clients.token_hash),
			   status = COALESCE(excluded.status, clients.status),
			   capabilities_json = COALESCE(excluded.capabilities_json, clients.capabilities_json),
			   last_seen_at = COALESCE(excluded.last_seen_at, clients.last_seen_at),
			   device_id = COALESCE(excluded.device_id, clients.device_id),
			   owner_user_id = COALESCE(excluded.owner_user_id, clients.owner_user_id)`,
		)
		.run(id, name, tokenHash, status, capabilitiesJson, lastSeenAt ?? now, now, deviceId, ownerUserId);
	return rowToClient(open().prepare("SELECT * FROM clients WHERE id = ?").get(id));
}

/** List registered sync clients, newest first. */
export function listClients() {
	return open()
		.prepare("SELECT * FROM clients ORDER BY created_at DESC")
		.all()
		.map(rowToClient);
}

/** Default 30s (~3× a 10s hub heartbeat); online is TTL-after-last-seen, not an explicit leave. */
export const SYNC_CLIENT_ONLINE_TTL_MS = Number.parseInt(
	process.env.TARGET_SYNC_CLIENT_ONLINE_TTL_MS ?? "30000",
	10,
);

/** True when the client heartbeated recently enough to count as connected. */
export function isSyncClientOnline(client, nowMs = Date.now(), ttlMs = SYNC_CLIENT_ONLINE_TTL_MS) {
	if (!client || client.status !== "active" || !client.lastSeenAt) return false;
	const seen = Date.parse(client.lastSeenAt);
	if (!Number.isFinite(seen)) return false;
	return nowMs - seen <= ttlMs;
}

/** Clients the operator can reach right now (recent heartbeat). */
export function listOnlineClients(ttlMs = SYNC_CLIENT_ONLINE_TTL_MS) {
	const now = Date.now();
	return listClients().filter((c) => isSyncClientOnline(c, now, ttlMs));
}

export const REMOTE_RESOURCE_DOMAINS = Object.freeze(["templates", "tcp_tools", "resource_sets", "pipelines"]);

function assertRemoteResourceDomain(domain) {
	if (!REMOTE_RESOURCE_DOMAINS.includes(domain)) throw rbacError("invalid_resource_domain", "unknown remote resource domain");
}

function rowToRemoteResource(row) {
	if (!row) return null;
	let data = {};
	try {
		data = JSON.parse(row.resource_json);
	} catch {
		data = {};
	}
	return {
		clientId: row.client_id,
		domain: row.domain,
		id: row.resource_id,
		name: row.name,
		data,
		revision: row.revision,
		updatedAt: row.updated_at,
	};
}

/** Stable command pipeline for a client's resource domain (separate from workflows). */
export function remoteResourceChannelId(clientId, domain) {
	assertRemoteResourceDomain(domain);
	return `resources:${clientId}:${domain}`;
}

export function listRemoteResources(clientId, domain) {
	assertRemoteResourceDomain(domain);
	return open()
		.prepare("SELECT * FROM remote_resources WHERE client_id = ? AND domain = ? ORDER BY name COLLATE NOCASE, resource_id")
		.all(clientId, domain)
		.map(rowToRemoteResource);
}

export function getRemoteResource(clientId, domain, resourceId) {
	assertRemoteResourceDomain(domain);
	return rowToRemoteResource(
		open().prepare("SELECT * FROM remote_resources WHERE client_id = ? AND domain = ? AND resource_id = ?").get(clientId, domain, resourceId),
	);
}

/** Upsert is safe for retrying a client event or acknowledged command. */
export function upsertRemoteResource({ clientId, domain, resource, updatedAt = null }) {
	assertRemoteResourceDomain(domain);
	const now = updatedAt ?? new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO remote_resources (client_id, domain, resource_id, name, resource_json, revision, updated_at)
			 VALUES (?, ?, ?, ?, ?, 1, ?)
			 ON CONFLICT(client_id, domain, resource_id) DO UPDATE SET
			   name = excluded.name, resource_json = excluded.resource_json,
			   revision = remote_resources.revision + 1, updated_at = excluded.updated_at`,
		)
		.run(clientId, domain, resource.id, resource.name, JSON.stringify(resource.data ?? {}), now);
	return getRemoteResource(clientId, domain, resource.id);
}

export function deleteRemoteResource(clientId, domain, resourceId) {
	assertRemoteResourceDomain(domain);
	return open()
		.prepare("DELETE FROM remote_resources WHERE client_id = ? AND domain = ? AND resource_id = ?")
		.run(clientId, domain, resourceId).changes > 0;
}

/** Enqueue a command for a client; sequence is per remote_id. */
export function enqueueCommand({
	id = null,
	clientId,
	remoteId = null,
	type,
	payload = {},
	createdAt = null,
}) {
	const v = validateCommand(type, payload);
	if (!v.ok) {
		const err = new Error("invalid command payload");
		err.statusCode = 400;
		err.errors = v.errors;
		throw err;
	}
	const db = open();
	const commandId = id ?? randomUUID();
	const now = createdAt ?? new Date().toISOString();
	const validatedPayload = v.value;
	db.exec("BEGIN IMMEDIATE");
	try {
		const maxRow = db.prepare("SELECT COALESCE(MAX(sequence), 0) AS mx FROM commands WHERE remote_id = ?").get(remoteId);
		const sequence = (maxRow?.mx ?? 0) + 1;
		db.prepare(
			`INSERT INTO commands (id, client_id, remote_id, type, payload_json, sequence, status, created_at, acked_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
		).run(commandId, clientId, remoteId, type, JSON.stringify(validatedPayload), sequence, now);
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
	return getCommandById(commandId);
}

/**
 * Claim pending commands for a client (pending → delivered).
 * Per remote_id, only the lowest pending sequence is claimable once prior
 * commands in that pipeline are acked or failed.
 */
export function claimPendingCommands(clientId, { limit = 10 } = {}) {
	const db = open();
	const claimed = [];
	db.exec("BEGIN IMMEDIATE");
	try {
		const pending = db
			.prepare(
				`SELECT * FROM commands
				 WHERE client_id = ? AND status = 'pending'
				 ORDER BY created_at ASC, sequence ASC`,
			)
			.all(clientId);
		const canClaim = db.prepare(
			`SELECT status FROM commands WHERE remote_id = ? AND sequence = ? LIMIT 1`,
		);
		const markDelivered = db.prepare(
			`UPDATE commands SET status = 'delivered' WHERE id = ? AND status = 'pending'`,
		);
		for (const row of pending) {
			if (claimed.length >= limit) break;
			if (row.sequence > 1 && row.remote_id) {
				const prev = canClaim.get(row.remote_id, row.sequence - 1);
				if (!prev || (prev.status !== "acked" && prev.status !== "failed")) continue;
			}
			const info = markDelivered.run(row.id);
			if (info.changes > 0) {
				claimed.push(rowToCommand({ ...row, status: "delivered" }));
			}
		}
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
	return claimed;
}

/** Acknowledge a delivered command (delivered → acked | failed). */
export function ackCommand({ commandId, clientId, status, ackedAt = null, result = null, error = null }) {
	if (status !== "acked" && status !== "failed") {
		throw new Error("ack status must be acked or failed");
	}
	const now = ackedAt ?? new Date().toISOString();
	const info = open()
		.prepare(
			`UPDATE commands
			 SET status = ?, acked_at = ?, result_json = COALESCE(result_json, ?), error_json = COALESCE(error_json, ?)
			 WHERE id = ? AND client_id = ? AND status IN ('delivered', 'pending')`,
		)
		.run(status, now, jsonObjectOrNull(result), jsonObjectOrNull(error), commandId, clientId);
	if (info.changes === 0) {
		const existing = getCommandById(commandId);
		if (existing?.clientId === clientId && (existing.status === "acked" || existing.status === "failed")) {
			return { ok: true, alreadyRecorded: true, command: existing };
		}
		return { ok: false, alreadyRecorded: false, command: existing };
	}
	return { ok: true, alreadyRecorded: false, command: getCommandById(commandId) };
}

/**
 * Store the hub's outcome (its result, or its error) for a command of `clientId` that has none yet.
 * Used for the `command.ack` event; the HTTP ack stores the same fields itself. Returns whether it stored.
 */
export function recordCommandOutcome({ commandId, clientId, result = null, error = null }) {
	const resultJson = jsonObjectOrNull(result);
	const errorJson = jsonObjectOrNull(error);
	if (resultJson == null && errorJson == null) return false;
	const info = open()
		.prepare(
			`UPDATE commands SET result_json = ?, error_json = ?
			 WHERE id = ? AND client_id = ? AND result_json IS NULL AND error_json IS NULL`,
		)
		.run(resultJson, errorJson, commandId, clientId);
	return info.changes > 0;
}

/** Insert a sync event idempotently by event id. Returns inserted | duplicate. */
export function insertSyncEvent({
	id,
	clientId,
	remoteId = null,
	type,
	payload = {},
	receivedAt = null,
	device = null,
}) {
	const now = receivedAt ?? new Date().toISOString();
	const info = open()
		.prepare(
			`INSERT OR IGNORE INTO sync_events (id, client_id, remote_id, type, payload_json, received_at, device_id, owner_user_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(id, clientId, remoteId, type, JSON.stringify(payload), now, device?.id ?? null, device?.ownerUserId ?? null);
	return info.changes > 0 ? "inserted" : "duplicate";
}

/** Look up a remote workflow by id. */
export function getRemoteWorkflowById(id) {
	const row = rowToRemoteWorkflow(open().prepare("SELECT * FROM remote_workflows WHERE id = ?").get(id));
	return row ? withReportedAgents([row])[0] : null;
}

/** Insert a remote workflow row. */
export function createRemoteWorkflow({
	id = null,
	clientId,
	name,
	status = "pending",
	conversationContext = null,
	sandbox = "docker",
	agent = null,
	templateId = null,
	recoveryModel = null,
	recoveryEffort = null,
	createdAt = null,
}) {
	const remoteId = id ?? randomUUID();
	const now = createdAt ?? new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO remote_workflows (id, client_id, name, status, local_id, conversation_context, sandbox, agent, template_id, recovery_model, recovery_effort, created_at)
			 VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(remoteId, clientId, name, status, conversationContext, sandbox, agent, templateId, recoveryModel, recoveryEffort, now);
	return getRemoteWorkflowById(remoteId);
}

/** Replace persisted TCP/RCI selections on a remote workflow. */
export function setRemoteWorkflowSelections(id, { tcpSelections, resourceSelections } = {}) {
	const existing = getRemoteWorkflowById(id);
	if (!existing) return null;
	const tcp = tcpSelections !== undefined ? tcpSelections : existing.tcpSelections;
	const resources = resourceSelections !== undefined ? resourceSelections : existing.resourceSelections;
	open()
		.prepare("UPDATE remote_workflows SET tcp_selections = ?, resource_selections = ? WHERE id = ?")
		.run(JSON.stringify(tcp), JSON.stringify(resources), id);
	return getRemoteWorkflowById(id);
}

/** Update conversation context on a remote workflow (server-side plan). */
export function updateRemoteWorkflowContext(id, conversationContext) {
	const info = open()
		.prepare("UPDATE remote_workflows SET conversation_context = ? WHERE id = ?")
		.run(conversationContext, id);
	return info.changes > 0 ? getRemoteWorkflowById(id) : null;
}

/** Count task steps planned for a remote workflow. */
export function countRemoteSteps(remoteId) {
	const row = open()
		.prepare("SELECT COUNT(*) AS n FROM remote_workflow_steps WHERE remote_id = ?")
		.get(remoteId);
	return row?.n ?? 0;
}

/** Mark a mirrored step as present on the client (command acked). */
export function markRemoteStepOnClient(remoteId, stepKey) {
	if (!remoteId || !stepKey) return false;
	const info = open()
		.prepare("UPDATE remote_workflow_steps SET on_client = 1 WHERE remote_id = ? AND step_key = ?")
		.run(remoteId, stepKey);
	return info.changes > 0;
}

/** Mark a step as waiting for the client to apply a pending change. */
export function markRemoteStepPendingSync(remoteId, stepKey) {
	if (!remoteId || !stepKey) return false;
	const info = open()
		.prepare("UPDATE remote_workflow_steps SET on_client = 0 WHERE remote_id = ? AND step_key = ?")
		.run(remoteId, stepKey);
	return info.changes > 0;
}

/** Reconcile on_client from command queue (acked vs in-flight). */
export function refreshRemoteStepClientSync(remoteId) {
	const db = open();
	db.prepare(
		`UPDATE remote_workflow_steps SET on_client = 1
		 WHERE remote_id = ?
		   AND step_key IN (
		     SELECT json_extract(payload_json, '$.step_key')
		     FROM commands
		     WHERE remote_id = ? AND type IN ('step.add', 'step.edit') AND status = 'acked'
		   )`,
	).run(remoteId, remoteId);
	db.prepare(
		`UPDATE remote_workflow_steps SET on_client = 0
		 WHERE remote_id = ?
		   AND step_key IN (
		     SELECT json_extract(payload_json, '$.step_key')
		     FROM commands
		     WHERE remote_id = ? AND type IN ('step.add', 'step.edit') AND status IN ('pending', 'delivered')
		   )`,
	).run(remoteId, remoteId);
}

/** Drop a remote workflow row and its mirrored plan after the client confirms delete. */
export function removeRemoteWorkflow(remoteId) {
	const db = open();
	db.exec("BEGIN IMMEDIATE");
	try {
		db.prepare("DELETE FROM remote_workflow_steps WHERE remote_id = ?").run(remoteId);
		db.prepare("DELETE FROM remote_workflows WHERE id = ?").run(remoteId);
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
	return true;
}

function isRemoteWorkflowAlreadyGoneError(message) {
	if (typeof message !== "string" || !message) return false;
	return /not mapped locally|unknown workflow/i.test(message);
}

function revertRemoteWorkflowDeleteState(remoteId) {
	const workflow = getRemoteWorkflowById(remoteId);
	if (!workflow || workflow.status !== "deleting") return;
	const steps = listRemoteSteps(remoteId);
	const allDone =
		steps.length > 0 &&
		steps.every((s) => s.status === "done" || s.status === "completed" || s.status === "failed");
	updateRemoteWorkflowStatus(remoteId, allDone ? "completed" : "draft");
}

/** Remove or revert remote workflows stuck in deleting after the delete command finished. */
export function reconcileStuckDeletingRemoteWorkflows() {
	const db = open();
	const acked = db
		.prepare(
			`SELECT rw.id FROM remote_workflows rw
			 WHERE rw.status = 'deleting'
			   AND EXISTS (
			     SELECT 1 FROM commands c
			     WHERE c.remote_id = rw.id AND c.type = 'workflow.delete' AND c.status = 'acked'
			   )`,
		)
		.all();
	for (const row of acked) removeRemoteWorkflow(row.id);

	const failed = db
		.prepare(
			`SELECT rw.id FROM remote_workflows rw
			 WHERE rw.status = 'deleting'
			   AND EXISTS (
			     SELECT 1 FROM commands c
			     WHERE c.remote_id = rw.id AND c.type = 'workflow.delete' AND c.status = 'failed'
			   )
			   AND NOT EXISTS (
			     SELECT 1 FROM commands c
			     WHERE c.remote_id = rw.id AND c.type = 'workflow.delete'
			       AND c.status IN ('pending', 'delivered')
			   )`,
		)
		.all();
	for (const row of failed) {
		const latestFail = db
			.prepare(
				`SELECT payload_json FROM sync_events
				 WHERE remote_id = ? AND type = 'command.ack'
				 ORDER BY received_at DESC LIMIT 30`,
			)
			.all(row.id)
			.map((r) => {
				try {
					return JSON.parse(r.payload_json ?? "{}");
				} catch {
					return {};
				}
			})
			.find((p) => p.status === "failed" && isRemoteWorkflowAlreadyGoneError(p.error?.message));
		if (latestFail) removeRemoteWorkflow(row.id);
		else revertRemoteWorkflowDeleteState(row.id);
	}
}

/** After a command finishes on the client, update the server-side plan mirror. */
export function applyCommandAckToPlan(command) {
	if (!command?.remoteId) return;
	if (command.type === "workflow.delete") {
		if (command.status === "acked") {
			removeRemoteWorkflow(command.remoteId);
			return;
		}
		if (command.status === "failed") {
			if (isRemoteWorkflowAlreadyGoneError(command.ackError)) {
				removeRemoteWorkflow(command.remoteId);
				return;
			}
			revertRemoteWorkflowDeleteState(command.remoteId);
			return;
		}
	}
	if (command.status !== "acked") return;
	if (command.type === "step.add" || command.type === "step.edit") {
		const stepKey = command.payload?.step_key;
		if (typeof stepKey === "string" && stepKey) markRemoteStepOnClient(command.remoteId, stepKey);
	}
}

/** List planned steps for a remote workflow in run order. */
export function listRemoteSteps(remoteId) {
	refreshRemoteStepClientSync(remoteId);
	return open()
		.prepare("SELECT * FROM remote_workflow_steps WHERE remote_id = ? ORDER BY order_index ASC, step_key ASC")
		.all(remoteId)
		.map(rowToRemoteStep);
}

/**
 * Next step_key that does not collide with existing keys.
 * Reuses the `step-N` convention: N is one more than the highest numeric suffix.
 */
export function nextRemoteStepKey(existingKeys = []) {
	let max = 0;
	for (const key of existingKeys) {
		const match = /^step-(\d+)$/.exec(String(key ?? ""));
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `step-${max + 1}`;
}

/** Insert or replace a planned step row (operator plan mirror). */
export function upsertRemoteStep({
	remoteId,
	stepKey,
	kind = "task",
	/** A standalone step's four settings. Any other kind has none. */
	standalone = {},
	orderIndex,
	description,
	acceptanceCriteria = null,
	manualReview = false,
	useSubagent = true,
	maxRetries = 0,
	retryIntervalSeconds = 0,
	recoverOnFailure = false,
	maxRecoveries = 1,
	status = "pending",
}) {
	const id = randomUUID();
	const settings = standaloneSettingsToWire(kind === "standalone" ? standalone : {});
	open()
		.prepare(
			`INSERT INTO remote_workflow_steps
			 (id, remote_id, step_key, kind, standalone_runner, standalone_model, standalone_permission_mode, standalone_sandbox, standalone_effort, order_index, description, acceptance_criteria, manual_review, use_subagent, max_retries, retry_interval_seconds, recover_on_failure, max_recoveries, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(remote_id, step_key) DO UPDATE SET
			   kind = excluded.kind,
			   standalone_runner = excluded.standalone_runner,
			   standalone_model = excluded.standalone_model,
			   standalone_permission_mode = excluded.standalone_permission_mode,
			   standalone_sandbox = excluded.standalone_sandbox,
			   standalone_effort = excluded.standalone_effort,
			   order_index = excluded.order_index,
			   description = excluded.description,
			   acceptance_criteria = excluded.acceptance_criteria,
			   manual_review = excluded.manual_review,
			   use_subagent = excluded.use_subagent,
			   max_retries = excluded.max_retries,
			   retry_interval_seconds = excluded.retry_interval_seconds,
			   recover_on_failure = excluded.recover_on_failure,
			   max_recoveries = excluded.max_recoveries,
			   status = COALESCE(excluded.status, remote_workflow_steps.status)`,
		)
		.run(
			id,
			remoteId,
			stepKey,
			kind,
			settings.standalone_runner,
			settings.standalone_model,
			settings.standalone_permission_mode,
			settings.standalone_sandbox,
			settings.standalone_effort,
			orderIndex,
			description,
			acceptanceCriteria,
			manualReview ? 1 : 0,
			// A standalone step never has a subagent.
			useSubagent && kind !== "standalone" ? 1 : 0,
			maxRetries,
			retryIntervalSeconds,
			recoverOnFailure ? 1 : 0,
			normalizeMaxRecoveries(maxRecoveries),
			status,
		);
	return open()
		.prepare("SELECT * FROM remote_workflow_steps WHERE remote_id = ? AND step_key = ?")
		.get(remoteId, stepKey);
}

/** Remove a planned step. */
export function deleteRemoteStep(remoteId, stepKey) {
	const info = open()
		.prepare("DELETE FROM remote_workflow_steps WHERE remote_id = ? AND step_key = ?")
		.run(remoteId, stepKey);
	return info.changes > 0;
}

/** Update step status from client events. */
export function updateRemoteStepStatus(remoteId, stepKey, status) {
	const info = open()
		.prepare("UPDATE remote_workflow_steps SET status = ? WHERE remote_id = ? AND step_key = ?")
		.run(status, remoteId, stepKey);
	return info.changes > 0;
}

/** Reorder a step and compact order_index for siblings. */
export function moveRemoteStep(remoteId, stepKey, toIndex) {
	const db = open();
	const steps = listRemoteSteps(remoteId);
	const current = steps.find((s) => s.stepKey === stepKey);
	if (!current) return false;
	const without = steps.filter((s) => s.stepKey !== stepKey);
	const clamped = Math.max(0, Math.min(toIndex, without.length));
	without.splice(clamped, 0, current);
	db.exec("BEGIN IMMEDIATE");
	try {
		for (let i = 0; i < without.length; i++) {
			db.prepare("UPDATE remote_workflow_steps SET order_index = ? WHERE remote_id = ? AND step_key = ?").run(
				i,
				remoteId,
				without[i].stepKey,
			);
		}
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
	return true;
}

/** Mirror an enqueued command into the server-side plan (best-effort). */
export function mirrorCommandToPlan({ remoteId, type, payload = {} }) {
	if (!remoteId) return;
	if (type === "step.add") {
		const stepKey = String(payload.step_key ?? "");
		const description = String(payload.description ?? "");
		if (!stepKey || !description.trim()) return;
		const orderIndex =
			typeof payload.order_index === "number" ? payload.order_index : countRemoteSteps(remoteId);
		upsertRemoteStep({
			remoteId,
			stepKey,
			kind: payload.kind ?? "task",
			standalone: standaloneSettingsFromWire(payload),
			orderIndex,
			description,
			acceptanceCriteria: payload.acceptance_criteria?.trim() || null,
			manualReview: payload.manual_review === true,
			useSubagent: payload.use_subagent !== false,
			maxRetries: payload.max_retries ?? 0,
			retryIntervalSeconds: payload.retry_interval_seconds ?? 0,
			recoverOnFailure: payload.recover_on_failure === true,
			maxRecoveries: normalizeMaxRecoveries(payload.max_recoveries),
		});
		return;
	}
	if (type === "step.edit") {
		const stepKey = String(payload.step_key ?? "");
		if (!stepKey) return;
		markRemoteStepPendingSync(remoteId, stepKey);
		const existing = open()
			.prepare("SELECT * FROM remote_workflow_steps WHERE remote_id = ? AND step_key = ?")
			.get(remoteId, stepKey);
		if (!existing) return;
		// As on the hub: the kind changes only when the edit names another one, and a
		// step that becomes an agent step gets a subagent unless the edit says no.
		const kind = payload.kind ?? existing.kind;
		const becomesAgent = kind === "task" && kind !== existing.kind;
		upsertRemoteStep({
			remoteId,
			stepKey,
			kind,
			// What the edit leaves out is kept, and a null clears it (inherited).
			standalone: standaloneSettingsFromWire({ ...existing, ...payload }),
			orderIndex: existing.order_index,
			description: typeof payload.description === "string" ? payload.description : existing.description,
			acceptanceCriteria:
				typeof payload.acceptance_criteria === "string"
					? payload.acceptance_criteria || null
					: existing.acceptance_criteria,
			manualReview:
				typeof payload.manual_review === "boolean" ? payload.manual_review : Boolean(existing.manual_review),
			useSubagent:
				typeof payload.use_subagent === "boolean" ? payload.use_subagent : becomesAgent || existing.use_subagent !== 0,
			maxRetries: typeof payload.max_retries === "number" ? payload.max_retries : existing.max_retries,
			retryIntervalSeconds:
				typeof payload.retry_interval_seconds === "number"
					? payload.retry_interval_seconds
					: existing.retry_interval_seconds,
			// Failure recovery: an edit that omits them keeps the stored values, as on the hub.
			recoverOnFailure:
				typeof payload.recover_on_failure === "boolean"
					? payload.recover_on_failure
					: existing.recover_on_failure === 1,
			maxRecoveries:
				typeof payload.max_recoveries === "number" ? payload.max_recoveries : (existing.max_recoveries ?? 1),
			status: existing.status,
		});
		return;
	}
	if (type === "step.remove") {
		deleteRemoteStep(remoteId, String(payload.step_key ?? ""));
		return;
	}
	if (type === "step.move") {
		moveRemoteStep(remoteId, String(payload.step_key ?? ""), payload.to_index ?? 0);
	}
}

/**
 * Apply client sync events to the mirrored plan (status only). Schedule and
 * archive events are mirrored by mirrorScheduleSyncEvent (and
 * schedule.instance_created applied before storage, by
 * applyScheduleInstanceCreated); they have no branch here.
 */
export function mirrorSyncEventToPlan({ remoteId, type, payload = {} }) {
	if (!remoteId) return;
	if (type === "workflow.status_changed" && typeof payload.to === "string") {
		const workflow = getRemoteWorkflowById(remoteId);
		if (workflow?.status === "deleting") return;
		updateRemoteWorkflowStatus(remoteId, payload.to);
		return;
	}
	if (type === "step.status_changed") {
		const stepKey = String(payload.step_key ?? "");
		const to = String(payload.to ?? "");
		if (stepKey && to) {
			updateRemoteStepStatus(remoteId, stepKey, to);
			markRemoteStepOnClient(remoteId, stepKey);
		}
		return;
	}
	if (type === "command.ack" && typeof payload.command_id === "string") {
		const command = getCommandById(payload.command_id);
		if (!command) return;
		const status = payload.status === "acked" ? "acked" : payload.status === "failed" ? "failed" : null;
		if (!status) return;
		applyCommandAckToPlan({
			...command,
			status,
			ackError: typeof payload.error?.message === "string" ? payload.error.message : undefined,
		});
	}
}

/**
 * Apply a client resource event after `sync_events` has accepted its event id.
 * Non-resource types (including the schedule/archive events) return false.
 */
export function mirrorResourceSyncEvent({ clientId, type, payload = {} }) {
	const match = /^(template|tcp-tool|resource-set|pipeline)\.(upserted|deleted)$/.exec(type);
	if (!match) return false;
	const domain = { template: "templates", "tcp-tool": "tcp_tools", "resource-set": "resource_sets", pipeline: "pipelines" }[match[1]];
	if (match[2] === "upserted" && payload.resource?.id && payload.resource?.name) {
		upsertRemoteResource({ clientId, domain, resource: payload.resource });
		return true;
	}
	if (match[2] === "deleted" && typeof payload.resource_id === "string") {
		deleteRemoteResource(clientId, domain, payload.resource_id);
		return true;
	}
	return false;
}

/** Update remote workflow status. Returns updated row or null if not found. */
export function updateRemoteWorkflowStatus(id, status) {
	const info = open().prepare("UPDATE remote_workflows SET status = ? WHERE id = ?").run(status, id);
	return info.changes > 0 ? getRemoteWorkflowById(id) : null;
}

/** List sync events, newest first. */
export function listSyncEvents({ clientId = null, remoteId = null, limit = 50 } = {}) {
	const lim = Math.min(200, Math.max(1, limit));
	const clauses = [];
	const params = [];
	if (clientId) {
		clauses.push("client_id = ?");
		params.push(clientId);
	}
	if (remoteId) {
		clauses.push("remote_id = ?");
		params.push(remoteId);
	}
	let sql = "SELECT * FROM sync_events";
	if (clauses.length) sql += ` WHERE ${clauses.join(" AND ")}`;
	sql += " ORDER BY received_at DESC LIMIT ?";
	params.push(lim);
	return open()
		.prepare(sql)
		.all(...params)
		.map(rowToSyncEvent);
}

/** Step keys the operator marked to run on the next start/resume/restart. */
export function getRunSelectedStepKeys(remoteId) {
	return open()
		.prepare(
			`SELECT step_key FROM remote_workflow_steps
			 WHERE remote_id = ? AND run_selected = 1
			 ORDER BY order_index ASC, step_key ASC`,
		)
		.all(remoteId)
		.map((row) => row.step_key);
}

/** Persist which planned steps the operator wants to run. */
export function updateRemoteStepRunSelection(remoteId, stepKeys) {
	const selected = new Set(stepKeys);
	const rows = open()
		.prepare("SELECT step_key FROM remote_workflow_steps WHERE remote_id = ?")
		.all(remoteId);
	const db = open();
	for (const row of rows) {
		db.prepare("UPDATE remote_workflow_steps SET run_selected = ? WHERE remote_id = ? AND step_key = ?").run(
			selected.has(row.step_key) ? 1 : 0,
			remoteId,
			row.step_key,
		);
	}
	return getRunSelectedStepKeys(remoteId);
}

/** Count mirrored steps not yet confirmed on the client. */
export function countStepsPendingSync(remoteId) {
	refreshRemoteStepClientSync(remoteId);
	const row = open()
		.prepare("SELECT COUNT(*) AS n FROM remote_workflow_steps WHERE remote_id = ? AND on_client = 0")
		.get(remoteId);
	return row?.n ?? 0;
}

/** List remote workflows, optionally filtered by client. */
export function listRemoteWorkflows({ clientId = null } = {}) {
	reconcileStuckDeletingRemoteWorkflows();
	const sql = clientId
		? `SELECT rw.*, (SELECT COUNT(*) FROM remote_workflow_steps rs WHERE rs.remote_id = rw.id) AS step_count
		   FROM remote_workflows rw WHERE rw.client_id = ? ORDER BY rw.created_at DESC`
		: `SELECT rw.*, (SELECT COUNT(*) FROM remote_workflow_steps rs WHERE rs.remote_id = rw.id) AS step_count
		   FROM remote_workflows rw ORDER BY rw.created_at DESC`;
	const rows = clientId ? open().prepare(sql).all(clientId) : open().prepare(sql).all();
	for (const row of rows) refreshRemoteStepClientSync(row.id);
	const pendingByRemote = open()
		.prepare(
			`SELECT remote_id, COUNT(*) AS steps_pending_sync
			 FROM remote_workflow_steps WHERE on_client = 0 GROUP BY remote_id`,
		)
		.all();
	const pendingMap = Object.fromEntries(pendingByRemote.map((p) => [p.remote_id, p.steps_pending_sync]));
	return withReportedAgents(
		rows.map((row) => rowToRemoteWorkflow({ ...row, steps_pending_sync: pendingMap[row.id] ?? 0 })),
	);
}

/** Commands waiting for the client to poll or ack. */
/** The newest commands of a remote workflow, any status, with their outcomes: what came back, not only what is queued. */
export function listRecentCommands(remoteId, limit = 20) {
	return open()
		.prepare(`SELECT * FROM commands WHERE remote_id = ? ORDER BY sequence DESC LIMIT ?`)
		.all(remoteId, limit)
		.map(rowToCommand);
}

export function listInFlightCommands(remoteId) {
	return open()
		.prepare(
			`SELECT * FROM commands
			 WHERE remote_id = ? AND status IN ('pending', 'delivered')
			 ORDER BY sequence ASC`,
		)
		.all(remoteId)
		.map(rowToCommand);
}

/** Remote workflow with its planned steps (operator detail view). */
export function getRemoteWorkflowDetail(id) {
	const workflow = getRemoteWorkflowById(id);
	if (!workflow) return null;
	const steps = listRemoteSteps(id);
	return {
		workflow: { ...workflow, stepCount: steps.length, stepsPendingSync: steps.filter((s) => !s.onClient).length },
		steps,
		pendingCommands: listInFlightCommands(id),
		recentCommands: listRecentCommands(id),
	};
}

// --- Scheduled series (D21) -------------------------------------------
//
// A schedule is a SERIES; every execution is its own remote workflow (an
// instance) pointing at it through series_id. The series row holds what the
// operator decided (spec, timezone, include_previous, cancelled or not); the
// per-instance columns on remote_workflows mirror what the hub reports
// (schedule_state, next_run_at, ...). The hub runs the schedule, so none of
// this is recomputed here.

/** Lifecycle of a series as the server sees it. */
export const REMOTE_SERIES_STATES = Object.freeze(["active", "cancelled", "broken"]);
/** Per-instance states, same vocabulary as the hub's SCHEDULE_STATES. */
export const REMOTE_SCHEDULE_STATES = Object.freeze(["armed", "fired", "missed", "cancelled", "broken"]);
/** Who created a remote workflow: an operator here, or the hub cloning a series instance (D16). */
export const REMOTE_WORKFLOW_CREATORS = Object.freeze(["server", "hub"]);

function seriesError(code, message) {
	const err = new Error(message ?? code);
	err.code = code;
	return err;
}

function rowToSeries(r) {
	if (!r) return null;
	let spec = null;
	try {
		spec = JSON.parse(r.spec_json);
	} catch {
		// A corrupt spec reads as null rather than breaking every listing.
	}
	return {
		id: r.id,
		clientId: r.client_id,
		name: r.name,
		spec,
		timezone: r.timezone,
		includePrevious: r.include_previous !== 0,
		state: r.state,
		createdBy: r.created_by ?? null,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
	};
}

function assertSeriesState(state) {
	if (!REMOTE_SERIES_STATES.includes(state)) throw seriesError("invalid_series_state", `invalid series state: ${state}`);
}

/** Insert a schedule series. `spec`/`timezone` are expected to be validated already (blueprint.mjs). */
export function createSeries({
	id = null,
	clientId,
	name,
	spec,
	timezone,
	includePrevious = true,
	state = "active",
	createdBy = null,
	createdAt = null,
}) {
	assertSeriesState(state);
	const seriesId = id ?? randomUUID();
	const now = createdAt ?? new Date().toISOString();
	open()
		.prepare(
			`INSERT INTO remote_schedule_series
			 (id, client_id, name, spec_json, timezone, include_previous, state, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(seriesId, clientId, name, JSON.stringify(spec), timezone, includePrevious ? 1 : 0, state, createdBy, now, now);
	return getSeries(seriesId);
}

/** Look up a series by id. */
export function getSeries(id) {
	return rowToSeries(open().prepare("SELECT * FROM remote_schedule_series WHERE id = ?").get(id));
}

/**
 * Patch a series. Only the keys present in `patch` change; updated_at always
 * moves. Returns the updated series, or null when it doesn't exist.
 */
export function updateSeries(id, patch = {}, { updatedAt = null } = {}) {
	const sets = [];
	const params = [];
	if (patch.name !== undefined) {
		sets.push("name = ?");
		params.push(patch.name);
	}
	if (patch.spec !== undefined) {
		sets.push("spec_json = ?");
		params.push(JSON.stringify(patch.spec));
	}
	if (patch.timezone !== undefined) {
		sets.push("timezone = ?");
		params.push(patch.timezone);
	}
	if (patch.includePrevious !== undefined) {
		sets.push("include_previous = ?");
		params.push(patch.includePrevious ? 1 : 0);
	}
	if (patch.state !== undefined) {
		assertSeriesState(patch.state);
		sets.push("state = ?");
		params.push(patch.state);
	}
	sets.push("updated_at = ?");
	params.push(updatedAt ?? new Date().toISOString());
	const info = open()
		.prepare(`UPDATE remote_schedule_series SET ${sets.join(", ")} WHERE id = ?`)
		.run(...params, id);
	return info.changes > 0 ? getSeries(id) : null;
}

/** Series of one client (every client of the org when `clientId` is null), newest first. */
export function listSeriesByClient(clientId = null) {
	const sql = clientId
		? "SELECT * FROM remote_schedule_series WHERE client_id = ? ORDER BY created_at DESC, rowid DESC"
		: "SELECT * FROM remote_schedule_series ORDER BY created_at DESC, rowid DESC";
	const stmt = open().prepare(sql);
	return (clientId ? stmt.all(clientId) : stmt.all()).map(rowToSeries);
}

/** Remote workflows that are instances of a series, oldest first (execution order). */
export function listSeriesInstances(seriesId) {
	const rows = open()
		.prepare("SELECT * FROM remote_workflows WHERE series_id = ? ORDER BY created_at ASC, rowid ASC")
		.all(seriesId)
		.map(rowToRemoteWorkflow);
	return withReportedAgents(rows);
}

const REMOTE_SCHEDULE_FIELD_COLUMNS = Object.freeze({
	seriesId: "series_id",
	scheduledFor: "scheduled_for",
	scheduleState: "schedule_state",
	nextRunAt: "next_run_at",
	archivedAt: "archived_at",
	createdBy: "created_by",
});

/**
 * Patch the schedule/archive columns of a remote workflow. Keys left undefined
 * are untouched; null clears (except createdBy, which is never null).
 */
export function setRemoteWorkflowScheduleFields(id, fields = {}) {
	if (fields.scheduleState != null && !REMOTE_SCHEDULE_STATES.includes(fields.scheduleState)) {
		throw seriesError("invalid_schedule_state", `invalid schedule state: ${fields.scheduleState}`);
	}
	if (fields.createdBy !== undefined && !REMOTE_WORKFLOW_CREATORS.includes(fields.createdBy)) {
		throw seriesError("invalid_created_by", `invalid created_by: ${fields.createdBy}`);
	}
	const sets = [];
	const params = [];
	for (const [key, column] of Object.entries(REMOTE_SCHEDULE_FIELD_COLUMNS)) {
		if (fields[key] === undefined) continue;
		sets.push(`${column} = ?`);
		params.push(fields[key]);
	}
	if (sets.length === 0) return getRemoteWorkflowById(id);
	const info = open()
		.prepare(`UPDATE remote_workflows SET ${sets.join(", ")} WHERE id = ?`)
		.run(...params, id);
	return info.changes > 0 ? getRemoteWorkflowById(id) : null;
}

// --- Schedule events from the hub (D18–D20) ---------------------------------

/**
 * Validate and apply `schedule.instance_created` (D19): the hub cloned the next
 * instance of a server series under a remote_id it minted (D16) and announces
 * it. Returns `{ ok: true, created }` or `{ ok: false, reason }`; a refusal
 * writes nothing and the hub marks its series broken.
 *
 * Checked, in order: the series exists in this org's DB (another org's series
 * is simply unknown here), belongs to THIS client and isn't cancelled; the
 * remote_id is new — or already this client's instance of the same series,
 * which makes a resend idempotent; previous_remote_id is an instance of the
 * series. The remote_id belonging to ANOTHER client is refused earlier, by the
 * route's generic foreign_remote_id check.
 */
export function applyScheduleInstanceCreated({ clientId, remoteId, payload = {} }) {
	if (!remoteId) return { ok: false, reason: "remote_id_required" };
	const seriesId = typeof payload.series_id === "string" ? payload.series_id : "";
	const name = typeof payload.name === "string" ? payload.name.trim() : "";
	if (!seriesId || !name) return { ok: false, reason: "invalid_payload" };
	const series = getSeries(seriesId);
	if (!series) return { ok: false, reason: "unknown_series" };
	if (series.clientId !== clientId) return { ok: false, reason: "foreign_series" };
	if (series.state === "cancelled") return { ok: false, reason: "series_cancelled" };

	const existing = getRemoteWorkflowById(remoteId);
	if (existing) {
		if (existing.clientId !== clientId) return { ok: false, reason: "foreign_remote_id" };
		if (existing.seriesId !== series.id) return { ok: false, reason: "remote_id_conflict" };
		return { ok: true, created: false, remoteWorkflow: existing };
	}

	const previousId = typeof payload.previous_remote_id === "string" ? payload.previous_remote_id : "";
	const previous = previousId ? getRemoteWorkflowById(previousId) : null;
	if (!previous || previous.clientId !== clientId || previous.seriesId !== series.id) {
		return { ok: false, reason: "invalid_previous_remote_id" };
	}

	const steps = Array.isArray(payload.steps) ? payload.steps : [];
	const stepKeys = steps.map((step) => (typeof step?.step_key === "string" ? step.step_key.trim() : ""));
	if (stepKeys.some((key) => !key) || new Set(stepKeys).size !== stepKeys.length) {
		return { ok: false, reason: "invalid_payload" };
	}

	const db = open();
	db.exec("BEGIN IMMEDIATE");
	try {
		createRemoteWorkflow({
			id: remoteId,
			clientId,
			name,
			status: "pending",
			conversationContext: typeof payload.conversation_context === "string" ? payload.conversation_context : null,
			sandbox: payload.sandbox === "host" ? "host" : "docker",
			agent: typeof payload.agent === "string" && payload.agent ? payload.agent : null,
			templateId: previous.templateId,
		});
		// A clone is armed the moment it exists: the hub clones the next
		// instance when the previous one FIRES (D3), which is why `previous`
		// moves to `fired` here. workflow.schedule_changed refines both later.
		setRemoteWorkflowScheduleFields(remoteId, {
			seriesId: series.id,
			scheduledFor: typeof payload.scheduled_for === "string" ? payload.scheduled_for : null,
			scheduleState: "armed",
			createdBy: "hub",
		});
		if (previous.scheduleState === "armed" || previous.scheduleState == null) {
			setRemoteWorkflowScheduleFields(previous.id, { scheduleState: "fired", nextRunAt: null });
		}
		steps.forEach((step, index) => {
			upsertRemoteStep({
				remoteId,
				stepKey: stepKeys[index],
				// Only a standalone step of the announcement carries a kind.
				kind: step.kind === "standalone" ? "standalone" : "task",
				standalone: standaloneSettingsFromWire(step),
				orderIndex: index,
				description: typeof step.description === "string" ? step.description : "",
				acceptanceCriteria: typeof step.acceptance_criteria === "string" ? step.acceptance_criteria : null,
				manualReview: step.manual_review === true,
				useSubagent: step.use_subagent !== false,
				maxRetries: Number.isInteger(step.max_retries) && step.max_retries >= 0 ? step.max_retries : 0,
				retryIntervalSeconds:
					Number.isInteger(step.retry_interval_seconds) && step.retry_interval_seconds >= 0 ? step.retry_interval_seconds : 0,
				// Failure recovery: an older hub's snapshot has neither, so the step defaults.
				recoverOnFailure: step.recover_on_failure === true,
				maxRecoveries: normalizeMaxRecoveries(step.max_recoveries),
			});
			// The hub already has these steps: they came from the clone.
			markRemoteStepOnClient(remoteId, stepKeys[index]);
		});
		setRemoteWorkflowSelections(remoteId, {
			tcpSelections: normalizeCatalogTcpSelections(payload.tcp_selections),
			resourceSelections: normalizeCatalogResourceSelections(payload.resource_selections),
		});
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
	return { ok: true, created: true, remoteWorkflow: getRemoteWorkflowById(remoteId) };
}

function rowToScheduleNotice(r) {
	return {
		id: r.id,
		clientId: r.client_id,
		seriesId: r.series_id,
		remoteId: r.remote_id ?? null,
		kind: r.kind,
		reason: r.reason ?? null,
		occurrences: parseRemoteSelectionJson(r.occurrences_json),
		createdAt: r.created_at,
	};
}

/** Missed/skipped runs of a series, newest first (for display). */
export function listScheduleNotices(seriesId, { limit = 20 } = {}) {
	return open()
		.prepare("SELECT * FROM remote_schedule_notices WHERE series_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
		.all(seriesId, Math.min(200, Math.max(1, limit)))
		.map(rowToScheduleNotice);
}

/**
 * Mirror the schedule/archive events (D20) after `sync_events` accepted them.
 * Only rows of THIS client are touched: the route already refuses a remote_id
 * owned by another client, and a series_id is checked here. Returns whether
 * anything was applied.
 */
export function mirrorScheduleSyncEvent({ clientId, eventId, remoteId, type, payload = {}, receivedAt = null }) {
	const now = receivedAt ?? new Date().toISOString();
	if (type === "workflow.archived" || type === "workflow.unarchived") {
		const workflow = remoteId ? getRemoteWorkflowById(remoteId) : null;
		if (!workflow || workflow.clientId !== clientId) return false;
		const archivedAt =
			type === "workflow.archived" ? (typeof payload.archived_at === "string" && payload.archived_at ? payload.archived_at : now) : null;
		setRemoteWorkflowScheduleFields(workflow.id, { archivedAt });
		return true;
	}
	if (!["workflow.schedule_changed", "schedule.run_missed", "schedule.run_skipped"].includes(type)) return false;
	const series = typeof payload.series_id === "string" ? getSeries(payload.series_id) : null;
	if (!series || series.clientId !== clientId) return false;
	const workflow = remoteId ? getRemoteWorkflowById(remoteId) : null;
	const instance = workflow && workflow.clientId === clientId && workflow.seriesId === series.id ? workflow : null;

	if (type === "workflow.schedule_changed") {
		const state = REMOTE_SCHEDULE_STATES.includes(payload.state) ? payload.state : null;
		if (instance) {
			setRemoteWorkflowScheduleFields(instance.id, {
				scheduleState: state,
				nextRunAt: typeof payload.next_run_at === "string" ? payload.next_run_at : null,
			});
		}
		// The series follows its current instance, except that the server's own
		// cancel is final: a stale "armed" racing workflow.cancel_schedule must
		// not revive it.
		let seriesState = null;
		if (state === "broken") seriesState = "broken";
		else if (state === "cancelled") seriesState = "cancelled";
		else if (state && series.state === "broken") seriesState = "active";
		if (seriesState && series.state !== "cancelled" && seriesState !== series.state) {
			updateSeries(series.id, { state: seriesState });
		}
		return true;
	}

	const occurrences =
		type === "schedule.run_missed"
			? (Array.isArray(payload.occurrences) ? payload.occurrences : []).filter((o) => typeof o === "string")
			: typeof payload.occurrence === "string"
				? [payload.occurrence]
				: [];
	open()
		.prepare(
			`INSERT OR IGNORE INTO remote_schedule_notices
			 (id, client_id, series_id, remote_id, kind, reason, occurrences_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			eventId ?? randomUUID(),
			clientId,
			series.id,
			instance?.id ?? null,
			type === "schedule.run_missed" ? "missed" : "skipped",
			type === "schedule.run_skipped" && typeof payload.reason === "string" ? payload.reason : null,
			JSON.stringify(occurrences),
			now,
		);
	return true;
}

// --- Server catalog (templates, TCP packs, RCI resource sets) ---------
//
// Server-owned library, same public shapes as the hub. Each domain uses one
// table with tags + payload JSON; remote_resources (per-client sync mirrors)
// is a different store and is not touched here.

const CATALOG_RESOURCE_KINDS = Object.freeze(["skill", "agent", "doc"]);
const CATALOG_STEP_NOTE_THEMES = Object.freeze(["warning", "success", "neutral"]);

function parseCatalogJson(raw, fallback) {
	try {
		return JSON.parse(raw ?? "");
	} catch {
		return fallback;
	}
}

function normalizeCatalogTags(tags) {
	if (!Array.isArray(tags)) return [];
	return tags.map((tag) => String(tag).trim()).filter((tag) => tag !== "");
}

function normalizeCatalogName(name) {
	return typeof name === "string" ? name.trim() : "";
}

function catalogIdSet(table) {
	const sql =
		table === "tcps"
			? "SELECT id FROM tcps"
			: table === "resource_sets"
				? "SELECT id FROM resource_sets"
				: null;
	if (!sql) return new Set();
	return new Set(open().prepare(sql).all().map((row) => row.id));
}

function normalizeCatalogTcpIds(tcpIds) {
	if (!Array.isArray(tcpIds)) return [];
	return [...new Set(tcpIds.map((id) => String(id).trim()).filter((id) => id !== ""))];
}

function normalizeCatalogTcpSelections(input) {
	if (!Array.isArray(input)) return [];
	const out = [];
	for (const raw of input) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
		const tcpId =
			typeof raw.tcpId === "string" ? raw.tcpId.trim() : typeof raw.mtpId === "string" ? raw.mtpId.trim() : "";
		if (tcpId === "") continue;
		let toolNames = null;
		if (raw.toolNames != null) {
			if (!Array.isArray(raw.toolNames)) continue;
			const names = [...new Set(raw.toolNames.map((name) => String(name).trim()).filter((name) => name !== ""))];
			toolNames = names.length === 0 ? null : names;
		}
		out.push({ tcpId, toolNames });
	}
	return out;
}

function normalizeCatalogResourceSelections(input) {
	if (!Array.isArray(input)) return [];
	const out = [];
	for (const raw of input) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
		const rawId = raw.resourceSetId ?? raw.skillSetId;
		const rawNames = raw.resourceNames ?? raw.skillNames;
		const resourceSetId = typeof rawId === "string" ? rawId.trim() : "";
		if (resourceSetId === "") continue;
		let resourceNames = null;
		if (rawNames != null) {
			if (!Array.isArray(rawNames)) continue;
			const names = [...new Set(rawNames.map((name) => String(name).trim()).filter((name) => name !== ""))];
			resourceNames = names.length === 0 ? null : names;
		}
		out.push({ resourceSetId, resourceNames });
	}
	return out;
}

/** null / empty names mean "all" and win over a partial list. */
function mergeSelectionNames(a, b) {
	if (!a || a.length === 0 || !b || b.length === 0) return null;
	return [...new Set([...a, ...b])];
}

/** Union by tcpId; null toolNames (all tools) wins. */
export function mergeTcpSelections(existing, incoming) {
	const map = new Map();
	for (const sel of existing ?? []) map.set(sel.tcpId, sel);
	for (const sel of incoming ?? []) {
		const prev = map.get(sel.tcpId);
		if (!prev) {
			map.set(sel.tcpId, sel);
			continue;
		}
		map.set(sel.tcpId, { tcpId: sel.tcpId, toolNames: mergeSelectionNames(prev.toolNames, sel.toolNames) });
	}
	return [...map.values()];
}

/** Union by resourceSetId; null resourceNames (all resources) wins. */
export function mergeResourceSelections(existing, incoming) {
	const map = new Map();
	for (const sel of existing ?? []) map.set(sel.resourceSetId, sel);
	for (const sel of incoming ?? []) {
		const prev = map.get(sel.resourceSetId);
		if (!prev) {
			map.set(sel.resourceSetId, sel);
			continue;
		}
		map.set(sel.resourceSetId, {
			resourceSetId: sel.resourceSetId,
			resourceNames: mergeSelectionNames(prev.resourceNames, sel.resourceNames),
		});
	}
	return [...map.values()];
}

function unknownCatalogError(code) {
	const err = new Error(code);
	err.statusCode = 422;
	err.code = code;
	return err;
}

/** Reject unknown catalog ids; drop tool names that are not on the pack. */
export function validateRemoteTcpSelections(input) {
	const normalized = normalizeCatalogTcpSelections(input);
	const out = [];
	for (const sel of normalized) {
		const tcp = getTcp(sel.tcpId);
		if (!tcp) throw unknownCatalogError(`unknown_tcp:${sel.tcpId}`);
		if (sel.toolNames == null) {
			out.push({ tcpId: sel.tcpId, toolNames: null });
			continue;
		}
		const names = sel.toolNames.filter((name) => tcp.tools.some((tool) => tool.name === name));
		if (names.length === 0) continue;
		out.push({
			tcpId: sel.tcpId,
			toolNames: names.length === tcp.tools.length ? null : names,
		});
	}
	return out;
}

/** Reject unknown catalog ids; drop resource names that are not in the set. */
export function validateRemoteResourceSelections(input) {
	const normalized = normalizeCatalogResourceSelections(input);
	const out = [];
	for (const sel of normalized) {
		const set = getResourceSet(sel.resourceSetId);
		if (!set) throw unknownCatalogError(`unknown_resource_set:${sel.resourceSetId}`);
		if (sel.resourceNames == null) {
			out.push({ resourceSetId: sel.resourceSetId, resourceNames: null });
			continue;
		}
		const names = sel.resourceNames.filter((name) => set.resources.some((resource) => resource.name === name));
		if (names.length === 0) continue;
		out.push({
			resourceSetId: sel.resourceSetId,
			resourceNames: names.length === set.resources.length ? null : names,
		});
	}
	return out;
}

function filterTcpSelectionsToServer(selections) {
	const known = catalogIdSet("tcps");
	return selections.filter((selection) => known.has(selection.tcpId));
}

function filterResourceSelectionsToServer(selections) {
	const known = catalogIdSet("resource_sets");
	return selections.filter((selection) => known.has(selection.resourceSetId));
}

function normalizeCatalogStepNoteTheme(value) {
	return CATALOG_STEP_NOTE_THEMES.includes(value) ? value : "neutral";
}

function normalizeCatalogTemplateStepNotes(notes) {
	if (!Array.isArray(notes)) return [];
	return notes
		.map((raw) => {
			const obj = raw ?? {};
			const content = typeof obj.content === "string" ? obj.content.trim() : "";
			if (content === "") return null;
			const id = typeof obj.id === "string" && obj.id !== "" ? obj.id : randomUUID();
			return { id, content, theme: normalizeCatalogStepNoteTheme(obj.theme) };
		})
		.filter((note) => note !== null);
}

/**
 * A command step keeps its pipeline reference and inputs. It never has an
 * acceptance criterion, a subagent or a manual review: the hub would not run
 * those for a command, and storing them would make the template say something
 * the hub does not do. Its description is filled from the pipeline's name when
 * the template is saved (resolveTemplateCommandSteps), so it is kept even when
 * empty here.
 *
 * It does keep its retry budget (the hub re-runs the whole pipeline) and its two
 * branch agents (the hub's docs/pipelines.md, "Branch agents"): `onSuccessTask`
 * runs when the pipeline passes, `onFailureTask` after each failed run. Each is
 * only a task; blank means no agent, and the key is then left out.
 */
function normalizeCatalogCommandStep(obj) {
	const pipelineInputs = {};
	if (obj.pipelineInputs && typeof obj.pipelineInputs === "object" && !Array.isArray(obj.pipelineInputs)) {
		for (const [key, value] of Object.entries(obj.pipelineInputs)) {
			if (typeof value === "string") pipelineInputs[key] = value;
		}
	}
	return {
		kind: "command",
		pipelineId: typeof obj.pipelineId === "string" ? obj.pipelineId.trim() : "",
		pipelineInputs,
		description: typeof obj.description === "string" ? obj.description.trim() : "",
		acceptanceCriteria: null,
		manualReview: false,
		useSubagent: false,
		maxRetries: Math.max(0, Math.floor(Number(obj.maxRetries ?? 0)) || 0),
		retryIntervalSeconds: Math.max(0, Math.floor(Number(obj.retryIntervalSeconds ?? 0)) || 0),
		recoverOnFailure: obj.recoverOnFailure === true,
		maxRecoveries: normalizeMaxRecoveries(obj.maxRecoveries),
		...branchTask("onSuccessTask", obj.onSuccessTask),
		...branchTask("onFailureTask", obj.onFailureTask),
	};
}

/**
 * A step's Failure recovery budget, as the hub reads it (normalizeMaxRecoveries
 * in the hub's db.ts): absent, null or blank = 1, the step default; otherwise a
 * whole number ≥ 0.
 */
export function normalizeMaxRecoveries(value) {
	if (value === undefined || value === null || value === "") return 1;
	const n = Math.floor(Number(value));
	return Number.isFinite(n) ? Math.max(0, n) : 1;
}

/** `{ [key]: task }` for a non-blank task, `{}` otherwise, so a template without branch agents keeps its old shape. */
function branchTask(key, value) {
	return typeof value === "string" && value.trim() !== "" ? { [key]: value.trim() } : {};
}

/**
 * Refuses a template with a step of a kind this server does not have, which
 * would otherwise be stored as an agent step. For the writes: what is stored
 * already went through here.
 */
function assertKnownStepKinds(steps) {
	if (!Array.isArray(steps)) return;
	const problems = steps.flatMap((step, index) =>
		isUnknownStepKind(step?.kind) ? [{ path: `steps[${index}].kind`, message: unknownStepKindMessage(step.kind) }] : [],
	);
	if (problems.length > 0) throw invalidTemplateStep(problems);
}

/** The 422 of a template whose steps can't be saved, with everything that is wrong with them. */
function invalidTemplateStep(problems) {
	const err = new Error("invalid_template_step");
	err.statusCode = 422;
	err.code = "invalid_template_step";
	err.errors = problems;
	return err;
}

/**
 * Agent steps, command steps and standalone steps. A standalone step is an agent
 * step with four settings of its own (null = inherited from the workflow) and
 * never a subagent.
 */
function normalizeCatalogTemplateSteps(steps) {
	if (!Array.isArray(steps)) return [];
	return steps
		.map((raw) => {
			const obj = raw ?? {};
			if (obj.kind === "command") return normalizeCatalogCommandStep(obj);
			const standalone = obj.kind === "standalone";
			const description = typeof obj.description === "string" ? obj.description.trim() : "";
			const acceptanceCriteria =
				typeof obj.acceptanceCriteria === "string" && obj.acceptanceCriteria.trim() !== ""
					? obj.acceptanceCriteria.trim()
					: null;
			const notes = normalizeCatalogTemplateStepNotes(obj.notes);
			return {
				...(standalone ? { kind: "standalone" } : {}),
				description,
				acceptanceCriteria,
				manualReview: obj.manualReview === true,
				useSubagent: standalone ? false : obj.useSubagent !== false,
				maxRetries: Math.max(0, Math.floor(Number(obj.maxRetries ?? 0)) || 0),
				retryIntervalSeconds: Math.max(0, Math.floor(Number(obj.retryIntervalSeconds ?? 0)) || 0),
				// Failure recovery, with the hub's step defaults when a template or a
				// bundle from before it omits them: off, and a budget of one.
				recoverOnFailure: obj.recoverOnFailure === true,
				maxRecoveries: normalizeMaxRecoveries(obj.maxRecoveries),
				...(standalone ? standaloneSettings(obj) : {}),
				...(notes.length > 0 ? { notes } : {}),
			};
		})
		// A command step is never dropped here: an empty pipeline id is refused at
		// save, instead of quietly deleting a step from the template.
		.filter((step) => step.kind === "command" || step.description !== "");
}

/**
 * Checks every command step of a template against the org's pipelines: the
 * pipeline must exist, and the step's inputs must match the pipeline's declared
 * inputs (no unknown key, every required input given). The same rule as the
 * hub's pipelineInputProblems. Fills an empty description with the pipeline's
 * name. Throws a 422 with the problems, so nothing is saved half-checked.
 *
 * `allowUnresolved` is for the bundle import only (importTemplateBundle): a step
 * whose pipeline is not in this org is kept with no pipeline, and the import
 * reports it, as the hub does. Every other caller keeps refusing it.
 */
function resolveTemplateCommandSteps(steps, { allowUnresolved = false } = {}) {
	const problems = [];
	const resolved = steps.map((step, index) => {
		if (step.kind !== "command") return step;
		const path = `steps[${index}]`;
		const pipeline = getPipeline(step.pipelineId);
		if (!pipeline) {
			if (!allowUnresolved) {
				problems.push({ path: `${path}.pipelineId`, message: `unknown pipeline "${step.pipelineId}"` });
			}
			return step;
		}
		const parsed = parsePipeline(pipeline.source);
		const declared = parsed.ok ? parsed.pipeline.inputs : {};
		for (const key of Object.keys(step.pipelineInputs)) {
			if (!Object.hasOwn(declared, key)) {
				problems.push({ path: `${path}.pipelineInputs.${key}`, message: `unknown input "${key}"` });
			}
		}
		for (const [name, spec] of Object.entries(declared)) {
			if (spec.required && spec.default === null && !Object.hasOwn(step.pipelineInputs, name)) {
				problems.push({ path: `${path}.pipelineInputs`, message: `missing input "${name}"` });
			}
		}
		return { ...step, description: step.description || pipeline.name };
	});
	if (problems.length > 0) throw invalidTemplateStep(problems);
	return resolved;
}

function resolveCatalogTemplateSelections(input, existing = null) {
	let tcpSelections = existing?.tcpSelections ?? [];
	if (input.tcpSelections !== undefined) tcpSelections = normalizeCatalogTcpSelections(input.tcpSelections);
	else if (input.tcpIds !== undefined) {
		tcpSelections = normalizeCatalogTcpIds(input.tcpIds).map((tcpId) => ({ tcpId }));
	}
	tcpSelections = filterTcpSelectionsToServer(tcpSelections);
	const tcpIds = tcpSelections.map((selection) => selection.tcpId);
	const resourceSelections =
		input.resourceSelections !== undefined
			? filterResourceSelectionsToServer(normalizeCatalogResourceSelections(input.resourceSelections))
			: (existing?.resourceSelections ?? []);
	return { tcpIds, tcpSelections, resourceSelections };
}

const CATALOG_SYNC_PERMISSIONS = Object.freeze({
	templates: "client.templates.sync",
	tcps: "client.tcp-tools.sync",
	resource_sets: "client.rci.sync",
	pipelines: "client.pipelines.sync",
});

function unknownRoleError(roleId) {
	const err = unknownCatalogError("unknown_role");
	err.roleId = roleId;
	return err;
}

function listCatalogSyncRoleIds(domain, resourceId) {
	return open()
		.prepare("SELECT role_id FROM catalog_sync_roles WHERE domain = ? AND resource_id = ? ORDER BY role_id")
		.all(domain, resourceId)
		.map((row) => row.role_id);
}

function normalizeCatalogSyncRoleIds(raw) {
	if (!Array.isArray(raw)) return [];
	return [...new Set(raw.map((id) => String(id).trim()).filter((id) => id !== ""))].sort();
}

function resolveCatalogSyncRoleIds(raw) {
	if (raw === undefined) return undefined;
	const roleIds = normalizeCatalogSyncRoleIds(raw);
	for (const roleId of roleIds) {
		if (!getRoleById(roleId)) throw unknownRoleError(roleId);
	}
	return roleIds;
}

function writeCatalogSyncRoles(domain, resourceId, roleIds) {
	const database = open();
	database.prepare("DELETE FROM catalog_sync_roles WHERE domain = ? AND resource_id = ?").run(domain, resourceId);
	const insert = database.prepare(
		"INSERT INTO catalog_sync_roles (domain, resource_id, role_id) VALUES (?, ?, ?)",
	);
	for (const roleId of roleIds) insert.run(domain, resourceId, roleId);
	return roleIds;
}

function deleteCatalogSyncRolesForResource(domain, resourceId) {
	open().prepare("DELETE FROM catalog_sync_roles WHERE domain = ? AND resource_id = ?").run(domain, resourceId);
}

/** The pipelines a template's command steps run, each once, in step order. */
function pipelineIdsOfSteps(steps) {
	return [...new Set(steps.filter((step) => step.kind === "command").map((step) => step.pipelineId))];
}

function rowToCatalogTemplate(row) {
	const tags = Array.isArray(parseCatalogJson(row.tags, [])) ? parseCatalogJson(row.tags, []).map((tag) => String(tag)) : [];
	const payload = parseCatalogJson(row.payload, {}) ?? {};
	const steps = normalizeCatalogTemplateSteps(payload.steps);
	const tcpSelections = filterTcpSelectionsToServer(
		normalizeCatalogTcpSelections(payload.tcpSelections).length > 0
			? normalizeCatalogTcpSelections(payload.tcpSelections)
			: normalizeCatalogTcpIds(payload.tcpIds).map((tcpId) => ({ tcpId })),
	);
	const resourceSelections = filterResourceSelectionsToServer(normalizeCatalogResourceSelections(payload.resourceSelections));
	return {
		id: row.id,
		name: row.name,
		tags,
		steps,
		tcpIds: tcpSelections.map((selection) => selection.tcpId),
		tcpSelections,
		// The pipelines this template runs, the way tcpIds lists its TCPs.
		pipelineIds: pipelineIdsOfSteps(steps),
		resourceSelections,
		syncRoleIds: listCatalogSyncRoleIds("templates", row.id),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function writeCatalogTemplatePayload(template) {
	return JSON.stringify({
		steps: template.steps,
		tcpIds: template.tcpIds,
		tcpSelections: template.tcpSelections,
		resourceSelections: template.resourceSelections,
	});
}

export function listTemplates() {
	return open()
		.prepare("SELECT * FROM templates ORDER BY created_at DESC, rowid DESC")
		.all()
		.map(rowToCatalogTemplate);
}

export function getTemplate(id) {
	const row = open().prepare("SELECT * FROM templates WHERE id = ?").get(id);
	return row ? rowToCatalogTemplate(row) : null;
}

export function createTemplate(input = {}, { allowUnresolved = false } = {}) {
	assertKnownStepKinds(input.steps);
	const syncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds) ?? [];
	const now = new Date().toISOString();
	const selections = resolveCatalogTemplateSelections(input);
	const steps = resolveTemplateCommandSteps(normalizeCatalogTemplateSteps(input.steps), { allowUnresolved });
	const template = {
		id: randomUUID(),
		name: normalizeCatalogName(input.name),
		tags: normalizeCatalogTags(input.tags),
		steps,
		...selections,
		pipelineIds: pipelineIdsOfSteps(steps),
		syncRoleIds,
		createdAt: now,
		updatedAt: now,
	};
	open()
		.prepare("INSERT INTO templates (id, name, tags, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(template.id, template.name, JSON.stringify(template.tags), writeCatalogTemplatePayload(template), template.createdAt, template.updatedAt);
	writeCatalogSyncRoles("templates", template.id, syncRoleIds);
	return template;
}

export function updateTemplate(id, input = {}) {
	const existing = getTemplate(id);
	if (!existing) return null;
	assertKnownStepKinds(input.steps);
	const incomingSyncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds);
	const selections = resolveCatalogTemplateSelections(input, existing);
	const steps =
		input.steps !== undefined
			? resolveTemplateCommandSteps(normalizeCatalogTemplateSteps(input.steps))
			: existing.steps;
	const template = {
		...existing,
		name: input.name !== undefined ? normalizeCatalogName(input.name) : existing.name,
		tags: input.tags !== undefined ? normalizeCatalogTags(input.tags) : existing.tags,
		steps,
		...selections,
		pipelineIds: pipelineIdsOfSteps(steps),
		syncRoleIds: incomingSyncRoleIds ?? existing.syncRoleIds,
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare("UPDATE templates SET name = ?, tags = ?, payload = ?, updated_at = ? WHERE id = ?")
		.run(template.name, JSON.stringify(template.tags), writeCatalogTemplatePayload(template), template.updatedAt, id);
	if (incomingSyncRoleIds !== undefined) writeCatalogSyncRoles("templates", id, incomingSyncRoleIds);
	return template;
}

export function deleteTemplate(id) {
	const deleted = open().prepare("DELETE FROM templates WHERE id = ?").run(id).changes > 0;
	if (deleted) deleteCatalogSyncRolesForResource("templates", id);
	return deleted;
}

function normalizeCatalogToolInputs(inputs) {
	if (!Array.isArray(inputs)) return [];
	const out = [];
	for (const raw of inputs) {
		const obj = raw ?? {};
		const name = typeof obj.name === "string" ? obj.name.trim() : "";
		const placeholder = typeof obj.placeholder === "string" ? obj.placeholder.trim() : "";
		const description = typeof obj.description === "string" ? obj.description.trim() : "";
		if (name === "" || placeholder === "") continue;
		out.push({
			name,
			placeholder: placeholder.startsWith("$") ? placeholder : `$${placeholder}`,
			description,
			required: obj.required === false ? false : true,
		});
	}
	return out;
}

function normalizeCatalogTokens(tokens) {
	if (tokens == null || typeof tokens !== "object" || Array.isArray(tokens)) return {};
	const out = {};
	for (const [key, value] of Object.entries(tokens)) {
		const name = String(key).trim();
		if (name === "") continue;
		out[name] = typeof value === "string" ? value : String(value ?? "");
	}
	return out;
}

function normalizeCatalogTcpTools(tools) {
	if (!Array.isArray(tools)) return [];
	return tools
		.map((raw) => {
			const obj = raw ?? {};
			const name = typeof obj.name === "string" ? obj.name.trim() : "";
			const description = typeof obj.description === "string" ? obj.description.trim() : "";
			const requestTemplate = typeof obj.requestTemplate === "string" ? obj.requestTemplate.trim() : "";
			if (name === "" || requestTemplate === "") return null;
			return {
				name,
				description,
				requestTemplate,
				inputs: normalizeCatalogToolInputs(obj.inputs),
				tokens: normalizeCatalogTokens(obj.tokens),
			};
		})
		.filter((tool) => tool !== null);
}

function rowToCatalogTcp(row) {
	const tags = Array.isArray(parseCatalogJson(row.tags, [])) ? parseCatalogJson(row.tags, []).map((tag) => String(tag)) : [];
	const payload = parseCatalogJson(row.payload, {}) ?? {};
	return {
		id: row.id,
		name: row.name,
		tags,
		tools: normalizeCatalogTcpTools(payload.tools),
		syncRoleIds: listCatalogSyncRoleIds("tcps", row.id),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export function listTcps() {
	return open()
		.prepare("SELECT * FROM tcps ORDER BY created_at DESC, rowid DESC")
		.all()
		.map(rowToCatalogTcp);
}

export function getTcp(id) {
	const row = open().prepare("SELECT * FROM tcps WHERE id = ?").get(id);
	return row ? rowToCatalogTcp(row) : null;
}

export function createTcp(input = {}) {
	const syncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds) ?? [];
	const now = new Date().toISOString();
	const tcp = {
		id: randomUUID(),
		name: normalizeCatalogName(input.name),
		tags: normalizeCatalogTags(input.tags),
		tools: normalizeCatalogTcpTools(input.tools),
		syncRoleIds,
		createdAt: now,
		updatedAt: now,
	};
	open()
		.prepare("INSERT INTO tcps (id, name, tags, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(tcp.id, tcp.name, JSON.stringify(tcp.tags), JSON.stringify({ tools: tcp.tools }), tcp.createdAt, tcp.updatedAt);
	writeCatalogSyncRoles("tcps", tcp.id, syncRoleIds);
	return tcp;
}

export function updateTcp(id, input = {}) {
	const existing = getTcp(id);
	if (!existing) return null;
	const incomingSyncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds);
	const tcp = {
		...existing,
		name: input.name !== undefined ? normalizeCatalogName(input.name) : existing.name,
		tags: input.tags !== undefined ? normalizeCatalogTags(input.tags) : existing.tags,
		tools: input.tools !== undefined ? normalizeCatalogTcpTools(input.tools) : existing.tools,
		syncRoleIds: incomingSyncRoleIds ?? existing.syncRoleIds,
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare("UPDATE tcps SET name = ?, tags = ?, payload = ?, updated_at = ? WHERE id = ?")
		.run(tcp.name, JSON.stringify(tcp.tags), JSON.stringify({ tools: tcp.tools }), tcp.updatedAt, id);
	if (incomingSyncRoleIds !== undefined) writeCatalogSyncRoles("tcps", id, incomingSyncRoleIds);
	return tcp;
}

export function deleteTcp(id) {
	const deleted = open().prepare("DELETE FROM tcps WHERE id = ?").run(id).changes > 0;
	if (deleted) deleteCatalogSyncRolesForResource("tcps", id);
	return deleted;
}

// --- Pipelines (docs/pipelines.md, "Phase 2") --------------------------------
// Stored as the raw YAML source. Every save runs pipeline-yaml.mjs (the port of
// the hub's validator) and refuses a document with errors, so the server never
// holds a pipeline the hub would reject. The name is the YAML `name`, not an
// input. Pipelines are never run here; the hub runs them.

export const PIPELINE_BUNDLE_KIND = "target.pipelines";

/** A save or delete that the store refuses. `code` is the HTTP error code. */
export class PipelineStoreError extends Error {
	constructor(code, { errors = [], index = null, templates = [] } = {}) {
		super(code);
		this.name = "PipelineStoreError";
		this.code = code;
		this.errors = errors;
		this.index = index;
		this.templates = templates;
	}
}

function rowToPipeline(row) {
	const tags = parseCatalogJson(row.tags, []);
	return {
		id: row.id,
		name: row.name,
		tags: Array.isArray(tags) ? tags.map((tag) => String(tag)) : [],
		source: row.source,
		sourceHash: row.source_hash,
		syncRoleIds: listCatalogSyncRoleIds("pipelines", row.id),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/** Validates a YAML source and returns its name. Throws `invalid_pipeline` with the parser's errors. */
export function checkPipelineSource(source, index = null) {
	const result = parsePipeline(typeof source === "string" ? source : "");
	if (!result.ok) throw new PipelineStoreError("invalid_pipeline", { errors: result.errors, index });
	return result.pipeline.name;
}

export function listPipelines() {
	return open()
		.prepare("SELECT * FROM pipelines ORDER BY created_at DESC, rowid DESC")
		.all()
		.map(rowToPipeline);
}

export function getPipeline(id) {
	const row = open().prepare("SELECT * FROM pipelines WHERE id = ?").get(id);
	return row ? rowToPipeline(row) : null;
}

/**
 * The oldest pipeline of this org whose text hashes to `hash`, or null. A bundle
 * import reuses it rather than storing a second copy of the same text.
 */
export function findPipelineByHash(hash) {
	const row = open()
		.prepare("SELECT * FROM pipelines WHERE source_hash = ? ORDER BY created_at ASC, rowid ASC LIMIT 1")
		.get(hash);
	return row ? rowToPipeline(row) : null;
}

export function createPipeline(input = {}) {
	const source = typeof input.source === "string" ? input.source : "";
	const name = checkPipelineSource(source);
	const syncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds) ?? [];
	const now = new Date().toISOString();
	const id = randomUUID();
	const tags = normalizeCatalogTags(input.tags);
	open()
		.prepare(
			"INSERT INTO pipelines (id, name, tags, source, source_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		)
		.run(id, name, JSON.stringify(tags), source, sourceHash(source), now, now);
	writeCatalogSyncRoles("pipelines", id, syncRoleIds);
	return getPipeline(id);
}

export function updatePipeline(id, input = {}) {
	const existing = getPipeline(id);
	if (!existing) return null;
	const incomingSyncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds);
	const source = input.source !== undefined ? input.source : existing.source;
	const name = input.source !== undefined ? checkPipelineSource(source) : existing.name;
	const tags = input.tags !== undefined ? normalizeCatalogTags(input.tags) : existing.tags;
	const now = new Date().toISOString();
	open()
		.prepare("UPDATE pipelines SET name = ?, tags = ?, source = ?, source_hash = ?, updated_at = ? WHERE id = ?")
		.run(name, JSON.stringify(tags), source, sourceHash(source), now, id);
	if (incomingSyncRoleIds !== undefined) writeCatalogSyncRoles("pipelines", id, incomingSyncRoleIds);
	return getPipeline(id);
}

/** Templates whose stored steps name this pipeline. Scans the raw payload, so it holds for any step shape. */
export function pipelineReferences(id) {
	return open()
		.prepare("SELECT id, name, payload FROM templates ORDER BY created_at DESC, rowid DESC")
		.all()
		.filter((row) => {
			const steps = parseCatalogJson(row.payload, {})?.steps;
			return Array.isArray(steps) && steps.some((step) => step?.pipelineId === id);
		})
		.map((row) => ({ id: row.id, name: row.name }));
}

export function deletePipeline(id) {
	const templates = pipelineReferences(id);
	if (templates.length > 0) throw new PipelineStoreError("in_use", { templates });
	const deleted = open().prepare("DELETE FROM pipelines WHERE id = ?").run(id).changes > 0;
	if (deleted) deleteCatalogSyncRolesForResource("pipelines", id);
	return deleted;
}

/**
 * Imports pipeline entries into this organization. Every entry is checked before
 * anything is written, so one bad entry writes nothing. An entry whose text is
 * already here (same recomputed hash) is REUSED: the existing row keeps its sync
 * roles, and the entry's own `syncRoleIds` do not change it. Any other entry is
 * created with the roles it names. The writes run in one transaction. Returns one
 * `{ pipeline, action }` per entry, in order, with `action` `created` or `reused`.
 */
export function importPipelines(items) {
	items.forEach((item, index) => {
		checkPipelineSource(item.source, index);
		resolveCatalogSyncRoleIds(item.syncRoleIds);
	});
	return inImmediateTransaction(() =>
		items.map((item) => {
			const existing = findPipelineByHash(sourceHash(item.source));
			if (existing) return { pipeline: existing, action: "reused" };
			const pipeline = createPipeline({ source: item.source, tags: item.tags, syncRoleIds: item.syncRoleIds });
			return { pipeline, action: "created" };
		}),
	);
}

export function catalogPipelineBundle(pipelines) {
	return {
		kind: PIPELINE_BUNDLE_KIND,
		schemaVersion: CATALOG_BUNDLE_SCHEMA_VERSION,
		exportedAt: new Date().toISOString(),
		pipelines: pipelines.map((pipeline) => ({
			name: pipeline.name,
			tags: pipeline.tags,
			source: pipeline.source,
		})),
	};
}

/** Keeps a bundled file path inside its resource folder; `..` segments empty the path. */
export function normalizeCatalogRelativePath(raw) {
	const cleaned = String(raw).trim().replaceAll("\\", "/").replace(/^\/+/, "");
	if (cleaned === "") return "";
	const parts = [];
	for (const segment of cleaned.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") return "";
		parts.push(segment);
	}
	return parts.join("/");
}

function catalogResourceSlug(name) {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug === "" ? "resource" : slug;
}

function normalizeCatalogResourceKind(raw) {
	const value = String(raw ?? "").trim().toLowerCase();
	return CATALOG_RESOURCE_KINDS.includes(value) ? value : "skill";
}

function normalizeCatalogEntryFile(raw, kind, name) {
	const base = String(raw ?? "")
		.trim()
		.replaceAll("\\", "/")
		.split("/")
		.filter((segment) => segment !== "" && segment !== "." && segment !== "..")
		.pop();
	if (base && /\.(md|markdown|mdx|mdown|mkd)$/i.test(base)) return base;
	return kind === "skill" ? "SKILL.md" : `${catalogResourceSlug(name)}.md`;
}

function normalizeCatalogResourceFiles(files) {
	if (!Array.isArray(files)) return [];
	const seen = new Set();
	const out = [];
	for (const raw of files) {
		const obj = raw ?? {};
		const path = typeof obj.path === "string" ? normalizeCatalogRelativePath(obj.path) : "";
		if (path === "" || seen.has(path)) continue;
		seen.add(path);
		out.push({ path, content: typeof obj.content === "string" ? obj.content : String(obj.content ?? "") });
	}
	return out;
}

function normalizeCatalogResources(resources) {
	if (!Array.isArray(resources)) return [];
	const seen = new Set();
	const out = [];
	for (const raw of resources) {
		const obj = raw ?? {};
		const name = typeof obj.name === "string" ? obj.name.trim() : "";
		const content = typeof obj.content === "string" ? obj.content : "";
		if (name === "" || seen.has(name)) continue;
		seen.add(name);
		const kind = normalizeCatalogResourceKind(obj.kind);
		out.push({
			name,
			description: typeof obj.description === "string" ? obj.description.trim() : "",
			kind,
			entryFile: normalizeCatalogEntryFile(obj.entryFile, kind, name),
			content,
			files: normalizeCatalogResourceFiles(obj.files),
		});
	}
	return out;
}

function rowToCatalogResourceSet(row) {
	const tags = Array.isArray(parseCatalogJson(row.tags, [])) ? parseCatalogJson(row.tags, []).map((tag) => String(tag)) : [];
	const payload = parseCatalogJson(row.payload, {}) ?? {};
	return {
		id: row.id,
		name: row.name,
		tags,
		resources: normalizeCatalogResources(payload.resources),
		syncRoleIds: listCatalogSyncRoleIds("resource_sets", row.id),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export function listResourceSets() {
	return open()
		.prepare("SELECT * FROM resource_sets ORDER BY created_at DESC, rowid DESC")
		.all()
		.map(rowToCatalogResourceSet);
}

export function getResourceSet(id) {
	const row = open().prepare("SELECT * FROM resource_sets WHERE id = ?").get(id);
	return row ? rowToCatalogResourceSet(row) : null;
}

export function createResourceSet(input = {}) {
	const syncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds) ?? [];
	const now = new Date().toISOString();
	const set = {
		id: randomUUID(),
		name: normalizeCatalogName(input.name),
		tags: normalizeCatalogTags(input.tags),
		resources: normalizeCatalogResources(input.resources),
		syncRoleIds,
		createdAt: now,
		updatedAt: now,
	};
	open()
		.prepare("INSERT INTO resource_sets (id, name, tags, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(set.id, set.name, JSON.stringify(set.tags), JSON.stringify({ resources: set.resources }), set.createdAt, set.updatedAt);
	writeCatalogSyncRoles("resource_sets", set.id, syncRoleIds);
	return set;
}

export function updateResourceSet(id, input = {}) {
	const existing = getResourceSet(id);
	if (!existing) return null;
	const incomingSyncRoleIds = resolveCatalogSyncRoleIds(input.syncRoleIds);
	const set = {
		...existing,
		name: input.name !== undefined ? normalizeCatalogName(input.name) : existing.name,
		tags: input.tags !== undefined ? normalizeCatalogTags(input.tags) : existing.tags,
		resources: input.resources !== undefined ? normalizeCatalogResources(input.resources) : existing.resources,
		syncRoleIds: incomingSyncRoleIds ?? existing.syncRoleIds,
		updatedAt: new Date().toISOString(),
	};
	open()
		.prepare("UPDATE resource_sets SET name = ?, tags = ?, payload = ?, updated_at = ? WHERE id = ?")
		.run(set.name, JSON.stringify(set.tags), JSON.stringify({ resources: set.resources }), set.updatedAt, id);
	if (incomingSyncRoleIds !== undefined) writeCatalogSyncRoles("resource_sets", id, incomingSyncRoleIds);
	return set;
}

export function deleteResourceSet(id) {
	const deleted = open().prepare("DELETE FROM resource_sets WHERE id = ?").run(id).changes > 0;
	if (deleted) deleteCatalogSyncRolesForResource("resource_sets", id);
	return deleted;
}

/**
 * Resources a linked-hub owner may pull, per domain. Requires
 * `client.<domain>.sync` and (admin role or a listing on the resource).
 * An empty allowlist means nobody except admin.
 */
export function listSyncableCatalog(ownerUserId) {
	const empty = { templates: [], tcps: [], resourceSets: [], pipelines: [] };
	const user = getAuthUserById(ownerUserId);
	if (!user) return empty;
	const permissions = getAuthUserPermissions(user);
	const isAdmin = user.role === ADMIN_ROLE_ID;
	const allow = (domain, items) => {
		if (!permissions.includes(CATALOG_SYNC_PERMISSIONS[domain])) return [];
		if (isAdmin) return items;
		return items.filter((item) => item.syncRoleIds.includes(user.role));
	};
	return {
		templates: allow("templates", listTemplates()),
		tcps: allow("tcps", listTcps()),
		resourceSets: allow("resource_sets", listResourceSets()),
		pipelines: allow("pipelines", listPipelines()),
	};
}

export const TEMPLATE_BUNDLE_KIND = "target.templates";
export const TCP_BUNDLE_KIND = "target.tcps";
export const RESOURCE_SET_BUNDLE_KIND = "target-server.resource-sets";
export const CATALOG_BUNDLE_SCHEMA_VERSION = 1;

/**
 * Wraps templates in a version 2 export, the same wire format the Target hub
 * writes (docs/pipelines.md, "Templates"). Every command step's pipeline is
 * embedded once in `pipelines[]`, however many steps use it, and the step carries
 * `pipelineRef` instead of the local `pipelineId`. A step whose pipeline is gone
 * gets neither, so the local id never leaves this server and the import reports
 * the step. No sync roles, org ids or other server-internal ids are written.
 */
export function catalogTemplateBundle(templates) {
	const embedded = [];
	// Keyed by content hash: two rows with the same text are one pipeline in the file.
	const refByHash = new Map();
	return {
		kind: TEMPLATE_BUNDLE_KIND,
		schemaVersion: TEMPLATE_BUNDLE_SCHEMA_VERSION,
		exportedAt: new Date().toISOString(),
		templates: templates.map((template) => ({
			name: template.name,
			tags: template.tags,
			steps: template.steps.map((step) => exportTemplateStep(step, embedded, refByHash)),
			tcpIds: template.tcpIds,
			tcpSelections: template.tcpSelections,
			resourceSelections: template.resourceSelections,
		})),
		pipelines: embedded,
	};
}

/** One step of a version 2 export: a command step names its embedded pipeline by `pipelineRef`. */
function exportTemplateStep(step, embedded, refByHash) {
	const { pipelineId, ...rest } = step;
	// The step shape the hub writes: an agent step is a `task` with `pipelineInputs: null`, and a
	// standalone or an unbound command step has `pipelineInputs: null` too.
	if (step.kind !== "command") return { ...rest, kind: step.kind ?? "task", pipelineInputs: null };
	if (!pipelineId) return { ...rest, pipelineInputs: null };
	const pipeline = getPipeline(pipelineId);
	if (!pipeline) return rest;
	// Recomputed from the text rather than read from the row: the file's hash is only a label,
	// and this keeps `sourceHash` and `source` in agreement with each other.
	const hash = sourceHash(pipeline.source);
	let ref = refByHash.get(hash);
	if (ref === undefined) {
		ref = `p${embedded.length + 1}`;
		refByHash.set(hash, ref);
		embedded.push({ ref, name: pipeline.name, tags: pipeline.tags, source: pipeline.source, sourceHash: hash });
	}
	return { ...rest, pipelineRef: ref };
}

/** A bundle the import refuses as a whole. `code` is the wire error the route answers with. */
export class TemplateBundleError extends Error {
	constructor(code) {
		super(code);
		this.name = "TemplateBundleError";
		this.code = code;
	}
}

/**
 * Reads the envelope of a template bundle of any supported version: an envelope,
 * a bare array of templates, or a bare single template. Refuses what it cannot
 * read as a bundle, and a newer version, before anything is written.
 */
function readTemplateBundle(input) {
	if (input === null || typeof input !== "object") throw new TemplateBundleError("invalid_bundle");
	let rawTemplates;
	let rawPipelines;
	if (Array.isArray(input)) {
		rawTemplates = input;
	} else if ("templates" in input || "kind" in input) {
		if (input.kind !== TEMPLATE_BUNDLE_KIND) throw new TemplateBundleError("unknown_kind");
		// Absent reads as the current version, as the hub's parser does.
		const version = input.schemaVersion === undefined ? TEMPLATE_BUNDLE_SCHEMA_VERSION : input.schemaVersion;
		if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
			throw new TemplateBundleError("invalid_bundle");
		}
		// Only a NEWER version is refused. An older one stays importable: its shape is a subset.
		if (version > TEMPLATE_BUNDLE_SCHEMA_VERSION) throw new TemplateBundleError("unsupported_schema_version");
		if (!Array.isArray(input.templates)) throw new TemplateBundleError("invalid_bundle");
		rawTemplates = input.templates;
		rawPipelines = input.pipelines;
	} else {
		rawTemplates = [input];
	}
	for (const raw of rawTemplates) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TemplateBundleError("invalid_bundle");
		// A nameless template is unusable, and the clearest sign the file is not one of ours.
		if (typeof raw.name !== "string" || raw.name.trim() === "") throw new TemplateBundleError("invalid_bundle");
	}
	if (rawTemplates.length === 0) throw new TemplateBundleError("empty_bundle");
	return { rawTemplates, rawPipelines };
}

/**
 * Reads `pipelines[]`, validating every entry's text before anything is written:
 * one invalid entry refuses the whole bundle, with every error listed. The name is
 * taken from the YAML and the hash is recomputed later, never read from the file.
 * A missing `pipelines` is an empty list (a version 1 bundle has none).
 */
function readBundlePipelines(raw) {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw new TemplateBundleError("invalid_bundle");
	const parsed = [];
	const refs = new Set();
	const errors = [];
	raw.forEach((item, index) => {
		if (item === null || typeof item !== "object" || Array.isArray(item)) throw new TemplateBundleError("invalid_bundle");
		// A duplicate ref would make two pipelines answer to one name: a broken file, not a pipeline problem.
		if (typeof item.ref !== "string" || item.ref.trim() === "" || refs.has(item.ref)) {
			throw new TemplateBundleError("invalid_bundle");
		}
		refs.add(item.ref);
		if (typeof item.source !== "string") {
			errors.push({ line: null, path: `pipelines[${index}].source`, message: "must be the pipeline's YAML text" });
			return;
		}
		const result = parsePipeline(item.source);
		if (!result.ok) {
			for (const e of result.errors) {
				errors.push({ ...e, path: `pipelines[${index}]${e.path ? `.${e.path}` : ""}` });
			}
			return;
		}
		parsed.push({
			ref: item.ref,
			name: result.pipeline.name,
			tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
			source: item.source,
		});
	});
	if (errors.length > 0) throw new PipelineStoreError("invalid_pipeline", { errors });
	return parsed;
}

/**
 * Resolves each embedded pipeline in this org. A pipeline whose recomputed hash
 * matches one already here is reused, sync roles untouched. Anything else is
 * created with NO sync roles, so it reaches no hub until an admin assigns some.
 * A name conflict is decided against the pipelines that were already here, before
 * this import writes anything, so a pipeline the import just created cannot make a
 * later entry look conflicted.
 */
function resolveBundlePipelines(entries) {
	const existing = listPipelines();
	const conflictsBefore = entries.map(({ name, source }) => {
		const hash = sourceHash(source);
		return findPipelineByHash(hash) === null && existing.some((p) => p.name === name && p.sourceHash !== hash);
	});
	const imports = [];
	const conflicts = [];
	entries.forEach(({ ref, tags, source }, i) => {
		const found = findPipelineByHash(sourceHash(source));
		const pipeline = found ?? createPipeline({ source, tags, syncRoleIds: [] });
		const action = found ? "reused" : "created";
		imports.push({ ref, action, pipelineId: pipeline.id, name: pipeline.name });
		if (action === "created" && conflictsBefore[i]) {
			conflicts.push({ code: "pipeline_name_conflict", ref, name: pipeline.name });
		}
	});
	return { imports, conflicts };
}

/**
 * Rewrites each command step's pipeline reference to a local `pipelineId`, before
 * the template is created. A version 2 `pipelineRef` is looked up in the pipelines
 * this import resolved. A version 1 `pipelineId` is kept only when that row exists
 * in this org, and is never matched by name. Anything that cannot be bound becomes
 * `pipelineId: null`, is reported, and loses its inputs, as the step has no pipeline.
 */
function bindBundleSteps(rawSteps, localIdByRef, problems, templateIndex) {
	if (!Array.isArray(rawSteps)) return rawSteps;
	return rawSteps.map((step, stepIndex) => {
		if (step === null || typeof step !== "object" || Array.isArray(step) || step.kind !== "command") return step;
		let pipelineId = null;
		if (step.pipelineRef !== undefined) {
			pipelineId = typeof step.pipelineRef === "string" ? (localIdByRef.get(step.pipelineRef) ?? null) : null;
			if (pipelineId === null) problems.push({ templateIndex, stepIndex, reason: "missing_ref" });
		} else if (typeof step.pipelineId === "string" && step.pipelineId.trim() !== "") {
			const id = step.pipelineId.trim();
			if (getPipeline(id)) pipelineId = id;
			else problems.push({ templateIndex, stepIndex, reason: "unknown_id" });
		} else {
			problems.push({ templateIndex, stepIndex, reason: "missing_ref" });
		}
		return pipelineId === null
			? { ...step, pipelineId, pipelineInputs: {} }
			: { ...step, pipelineId };
	});
}

/** Runs `fn` inside one `BEGIN IMMEDIATE` transaction on this org's database: all of it, or nothing. */
function inImmediateTransaction(fn) {
	const database = open();
	database.exec("BEGIN IMMEDIATE");
	try {
		const result = fn();
		database.exec("COMMIT");
		return result;
	} catch (err) {
		database.exec("ROLLBACK");
		throw err;
	}
}

/**
 * Imports a template bundle of any supported version. The envelope and every
 * embedded pipeline are checked before anything is written. Then the pipelines and
 * the templates land in ONE transaction, so a failure (a template that does not
 * pass the normal checks, for one) leaves nothing behind.
 *
 * Returns `{ templates, pipelines: [{ ref, action, pipelineId, name }], warnings }`.
 * `action` is `created` or `reused`. The warnings use the hub's codes:
 * `pipeline_name_conflict`, and `unresolved_pipeline` with reason `missing_ref` or
 * `unknown_id`. A step the import cannot bind is kept with no pipeline and reported.
 */
export function importTemplateBundle(input) {
	const { rawTemplates, rawPipelines } = readTemplateBundle(input);
	const embedded = readBundlePipelines(rawPipelines);
	return inImmediateTransaction(() => {
		const { imports, conflicts } = resolveBundlePipelines(embedded);
		const localIdByRef = new Map(imports.map((p) => [p.ref, p.pipelineId]));
		const problems = [];
		const templates = rawTemplates.map((raw, templateIndex) =>
			createTemplate(
				{
					name: raw.name,
					tags: raw.tags,
					steps: bindBundleSteps(raw.steps, localIdByRef, problems, templateIndex),
					tcpIds: raw.tcpIds,
					tcpSelections: raw.tcpSelections,
					resourceSelections: raw.resourceSelections,
				},
				{ allowUnresolved: true },
			),
		);
		const unresolved = problems.map((p) => ({
			code: "unresolved_pipeline",
			template: templates[p.templateIndex].name,
			stepIndex: p.stepIndex,
			reason: p.reason,
		}));
		return { templates, pipelines: imports, warnings: [...conflicts, ...unresolved] };
	});
}

export function catalogTcpBundle(tcps) {
	return {
		kind: TCP_BUNDLE_KIND,
		schemaVersion: CATALOG_BUNDLE_SCHEMA_VERSION,
		exportedAt: new Date().toISOString(),
		tcps: tcps.map((tcp) => ({
			name: tcp.name,
			tags: tcp.tags,
			tools: tcp.tools.map((tool) => ({
				...tool,
				tokens: Object.fromEntries(Object.keys(tool.tokens ?? {}).map((key) => [key, ""])),
			})),
		})),
	};
}

export function catalogResourceSetBundle(resourceSets) {
	return {
		kind: RESOURCE_SET_BUNDLE_KIND,
		resourceSets: resourceSets.map((set) => ({
			name: set.name,
			tags: set.tags,
			resources: set.resources,
		})),
	};
}

// ---------------------------------------------------------------------------
// OpenTelemetry export: config, outbox and export state (current org only)
// ---------------------------------------------------------------------------

const OTEL_SIGNALS = ["traces", "metrics"];

function otelError(code, message, statusCode = 400) {
	const e = new Error(message);
	e.code = code;
	e.statusCode = statusCode;
	return e;
}

function parseOtelSignals(text) {
	const set = new Set(String(text ?? "").split(","));
	return OTEL_SIGNALS.filter((s) => set.has(s));
}

function readHeaderEnvelopes(raw) {
	try {
		const parsed = JSON.parse(raw || "{}");
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function otelConfigFromRow(row, orgId, { includeSecrets }) {
	const envelopes = readHeaderEnvelopes(row.headers_enc);
	const headers = {};
	const masked = [];
	for (const [name, envelope] of Object.entries(envelopes)) {
		let value = null;
		try {
			value = decryptSecret(orgId, envelope);
		} catch {
			// Key missing or rotated away: the header is kept but unreadable.
		}
		if (includeSecrets) {
			if (value !== null) headers[name] = value;
		} else {
			masked.push({ name, masked: value === null ? "••••" : maskSecret(value) });
		}
	}
	return {
		enabled: row.enabled === 1,
		endpoint: row.endpoint,
		headers: includeSecrets ? headers : masked,
		signals: parseOtelSignals(row.signals),
		sendContent: row.send_content === 1,
		metricsTemporality: row.metrics_temporality === "cumulative" ? "cumulative" : "delta",
		langfuseAttrs: row.langfuse_attrs === 1,
		enabledAt: row.enabled_at,
		lastOkAt: row.last_ok_at,
		lastError: row.last_error,
		updatedAt: row.updated_at,
	};
}

/**
 * The org's export config, or null when never saved. Header values are masked
 * (`{name, masked}`) unless `includeSecrets` (worker use only), which returns
 * `headers` as a name → plaintext map and drops headers that cannot be decrypted.
 */
export function getOtelConfig({ includeSecrets = false } = {}) {
	const row = open().prepare("SELECT * FROM otel_exports WHERE id = 1").get();
	if (!row) return null;
	return otelConfigFromRow(row, currentOrgId(), { includeSecrets });
}

/**
 * Create or update the config. `headers` is a name → value map describing the
 * FULL header set: a name with a value is (re-)encrypted, a name whose value is
 * omitted (undefined/null/"") keeps the stored secret, and names not listed are
 * removed. `enabled_at` is stamped when the exporter goes from off to on.
 * Turning it on or writing a new header value needs a secrets key (fail closed).
 * A new config that omits `sendContent` stores it ON; an existing one keeps its stored value.
 * Likewise a new config that omits `metricsTemporality` stores "cumulative"; an existing one keeps its stored value.
 */
export function saveOtelConfig(input = {}) {
	const d = open();
	const orgId = currentOrgId();
	const now = new Date().toISOString();
	const prev = d.prepare("SELECT * FROM otel_exports WHERE id = 1").get();
	const enabled = input.enabled ?? prev?.enabled === 1;
	if (enabled && !secretsAvailable()) {
		throw new SecretsError("secrets_unavailable", "TARGET_SECRETS_KEY is not configured");
	}
	const stored = readHeaderEnvelopes(prev?.headers_enc);
	let headersEnc = prev?.headers_enc ?? "{}";
	if (input.headers !== undefined) {
		const next = {};
		for (const [name, value] of Object.entries(input.headers ?? {})) {
			if (typeof value === "string" && value !== "") next[name] = encryptSecret(orgId, value);
			else if (stored[name]) next[name] = stored[name];
			else throw otelError("header_value_required", `Header "${name}" needs a value`);
		}
		headersEnc = JSON.stringify(next);
	}
	const signals = input.signals !== undefined ? parseOtelSignals(input.signals.join(",")).join(",") : (prev?.signals ?? "traces,metrics");
	const flag = (v, old) => (v === undefined ? (old ?? 0) : v ? 1 : 0);
	// Send content is ON for a configuration that is being created; a stored choice is never changed here.
	const sendContent = input.sendContent === undefined && !prev ? 1 : flag(input.sendContent, prev?.send_content);
	const metricsTemporality = input.metricsTemporality ?? prev?.metrics_temporality ?? "cumulative";
	const enabledAt = enabled ? (prev?.enabled === 1 && prev.enabled_at ? prev.enabled_at : now) : (prev?.enabled_at ?? null);
	d.prepare(
		`INSERT INTO otel_exports (id, enabled, endpoint, headers_enc, signals, send_content, metrics_temporality, langfuse_attrs, enabled_at, last_ok_at, last_error, updated_at)
		 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, endpoint = excluded.endpoint, headers_enc = excluded.headers_enc,
		   signals = excluded.signals, send_content = excluded.send_content, metrics_temporality = excluded.metrics_temporality, langfuse_attrs = excluded.langfuse_attrs,
		   enabled_at = excluded.enabled_at, updated_at = excluded.updated_at`,
	).run(
		enabled ? 1 : 0,
		input.endpoint ?? prev?.endpoint ?? "",
		headersEnc,
		signals,
		sendContent,
		metricsTemporality,
		flag(input.langfuseAttrs, prev?.langfuse_attrs),
		enabledAt,
		prev?.last_ok_at ?? null,
		prev?.last_error ?? null,
		now,
	);
	// Stored totals belong to one temporality: a change starts cumulative at 0 and never leaves stale totals for delta.
	if (prev && (prev.metrics_temporality ?? "delta") !== metricsTemporality) d.exec("DELETE FROM otel_metric_series");
	return getOtelConfig();
}

/** Remove the config, the outbox and the export state for the current org. */
export function deleteOtelConfig() {
	const d = open();
	d.exec("BEGIN IMMEDIATE");
	try {
		const removed = d.prepare("DELETE FROM otel_exports").run().changes > 0;
		d.exec("DELETE FROM otel_outbox; DELETE FROM otel_export_state; DELETE FROM otel_metric_series;");
		d.exec("COMMIT");
		return removed;
	} catch (err) {
		d.exec("ROLLBACK");
		throw err;
	}
}

/** Queue one event for export. Idempotent per event id; returns true when a row was added. */
export function enqueueOtelEvent(eventId, kind, now = new Date().toISOString()) {
	return (
		open()
			.prepare("INSERT OR IGNORE INTO otel_outbox (event_id, kind, status, attempts, next_attempt_at, created_at) VALUES (?, ?, 'pending', 0, ?, ?)")
			.run(eventId, kind, now, now).changes > 0
	);
}

/** Pending rows that are due, oldest first. There is a single worker per process, so claiming is a read. */
export function claimOtelOutboxBatch(limit = 100, now = new Date().toISOString()) {
	return open()
		.prepare(
			`SELECT id, event_id AS eventId, kind, attempts, next_attempt_at AS nextAttemptAt, created_at AS createdAt
			 FROM otel_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?`,
		)
		.all(now, limit);
}

const idPlaceholders = (ids) => ids.map(() => "?").join(",");

/**
 * Mark rows sent. Optional `states` (`{workflowId, sessionId, state}`) are
 * written in the SAME transaction, so a crash can never leave rows sent without
 * their cumulative state (or the reverse), which would double-count metrics.
 */
export function markOtelSent(ids, states = [], series = []) {
	if (!ids.length && !states.length && !series.length) return 0;
	const d = open();
	d.exec("BEGIN IMMEDIATE");
	try {
		let n = 0;
		if (ids.length) n = d.prepare(`UPDATE otel_outbox SET status = 'sent' WHERE id IN (${idPlaceholders(ids)})`).run(...ids).changes;
		for (const s of states) writeOtelExportState(d, s);
		for (const s of series) writeOtelMetricSeries(d, s);
		d.exec("COMMIT");
		return n;
	} catch (err) {
		d.exec("ROLLBACK");
		throw err;
	}
}

export function markOtelDead(ids) {
	if (!ids.length) return 0;
	return open().prepare(`UPDATE otel_outbox SET status = 'dead' WHERE id IN (${idPlaceholders(ids)})`).run(...ids).changes;
}

/** Count one more failed attempt and push the rows back to `nextAttemptAt`. */
export function markOtelRetry(ids, nextAttemptAt) {
	if (!ids.length) return 0;
	return open()
		.prepare(`UPDATE otel_outbox SET attempts = attempts + 1, next_attempt_at = ? WHERE id IN (${idPlaceholders(ids)})`)
		.run(nextAttemptAt, ...ids).changes;
}

/** Drop rows older than `maxAgeDays` (any status); returns how many were removed. */
export function pruneOtelOutbox(maxAgeDays, now = new Date()) {
	const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
	return open().prepare("DELETE FROM otel_outbox WHERE created_at < ?").run(cutoff).changes;
}

/** Row counts per status, for the settings status block. */
export function otelOutboxCounts() {
	const counts = { pending: 0, sent: 0, dead: 0 };
	for (const r of open().prepare("SELECT status, COUNT(*) AS n FROM otel_outbox GROUP BY status").all()) counts[r.status] = r.n;
	return counts;
}

const otelSessionKey = (s) => s ?? "";

/** Exported-so-far totals for a session, in the `previousState` shape of `computeUsageDelta`; null if none. */
export function getOtelExportState(workflowId, sessionId = null) {
	const r = open()
		.prepare("SELECT * FROM otel_export_state WHERE workflow_id = ? AND session_id = ?")
		.get(workflowId, otelSessionKey(sessionId));
	if (!r) return null;
	return {
		tokens: { input: r.last_input_tokens, output: r.last_output_tokens, cache_read: r.last_cache_read, cache_creation: r.last_cache_creation },
		costUsd: r.last_cost_usd,
	};
}

function writeOtelExportState(d, { workflowId, sessionId = null, state, now = new Date().toISOString() }) {
	const t = state.tokens ?? {};
	d.prepare(
		`INSERT INTO otel_export_state (workflow_id, session_id, last_input_tokens, last_output_tokens, last_cache_read, last_cache_creation, last_cost_usd, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(workflow_id, session_id) DO UPDATE SET last_input_tokens = excluded.last_input_tokens,
		   last_output_tokens = excluded.last_output_tokens, last_cache_read = excluded.last_cache_read,
		   last_cache_creation = excluded.last_cache_creation, last_cost_usd = excluded.last_cost_usd, updated_at = excluded.updated_at`,
	).run(workflowId, otelSessionKey(sessionId), t.input ?? 0, t.output ?? 0, t.cache_read ?? 0, t.cache_creation ?? 0, state.costUsd ?? 0, now);
}

/** The persisted running totals, keyed by series key, in the shape `buildMetrics` takes as `seriesByKey`. */
export function loadOtelMetricSeries() {
	const out = {};
	for (const r of open().prepare("SELECT * FROM otel_metric_series").all()) {
		out[r.series_key] = {
			key: r.series_key,
			kind: r.kind,
			name: r.name,
			attributes: JSON.parse(r.attributes_json),
			...(r.kind === "sum"
				? { value: r.value }
				: { count: r.count, sum: r.sum, min: r.min, max: r.max, buckets: JSON.parse(r.buckets_json ?? "[]") }),
			startTimeUnixNano: r.start_time_unix_nano,
		};
	}
	return out;
}

function writeOtelMetricSeries(d, s, now = new Date().toISOString()) {
	d.prepare(
		`INSERT INTO otel_metric_series (series_key, name, kind, attributes_json, value, count, sum, min, max, buckets_json, start_time_unix_nano, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(series_key) DO UPDATE SET value = excluded.value, count = excluded.count, sum = excluded.sum, min = excluded.min,
		   max = excluded.max, buckets_json = excluded.buckets_json, updated_at = excluded.updated_at`,
	).run(
		s.key,
		s.name,
		s.kind,
		JSON.stringify(s.attributes),
		s.value ?? 0,
		s.count ?? 0,
		s.sum ?? 0,
		s.min ?? null,
		s.max ?? null,
		s.buckets ? JSON.stringify(s.buckets) : null,
		String(s.startTimeUnixNano),
		now,
	);
}

/** Upsert the exported totals for one session. Prefer `markOtelSent(ids, states)` when marking rows sent. */
export function setOtelExportState(workflowId, sessionId, state) {
	writeOtelExportState(open(), { workflowId, sessionId, state });
}

/** Record the outcome of a delivery attempt: success stamps `last_ok_at` and clears the error. */
export function recordOtelResult({ ok, error = null, at = new Date().toISOString() }) {
	const d = open();
	if (ok) d.prepare("UPDATE otel_exports SET last_ok_at = ?, last_error = NULL WHERE id = 1").run(at);
	else d.prepare("UPDATE otel_exports SET last_error = ? WHERE id = 1").run(String(error ?? "error").slice(0, 500));
}

/** `enabled_at` while the exporter is on for the current org, else null. One indexed single-row read, used by the ingest hook. */
export function otelEnqueueGate() {
	const row = open().prepare("SELECT enabled, enabled_at FROM otel_exports WHERE id = 1").get();
	return row && row.enabled === 1 ? row.enabled_at : null;
}

/** Event rows for the outbox worker, with the sender's display name; ids that no longer exist are simply absent. */
export function loadOtelEvents(eventIds) {
	const out = [];
	const d = open();
	for (let i = 0; i < eventIds.length; i += 400) {
		const chunk = eventIds.slice(i, i + 400);
		out.push(
			...d
				.prepare(
					`SELECT e.id, e.instance_id, e.kind, e.workflow_id, e.session_id, e.created_at, e.received_at, e.data, i.display_name AS user_name
					 FROM events e LEFT JOIN instances i ON i.instance_id = e.instance_id
					 WHERE e.id IN (${chunk.map(() => "?").join(",")})`,
				)
				.all(...chunk),
		);
	}
	return out;
}

/** workflow_id → runner announced by the workflow's events, as a plain object. */
export function otelRunnersByWorkflow(workflowIds) {
	return Object.fromEntries(latestWorkflowAgents([...new Set(workflowIds.filter(Boolean))]));
}
