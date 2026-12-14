import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

/**
 * A database created before client.memory.edit existed upgrades by itself on
 * boot: the auth_role_permissions CHECK is rebuilt, the administrator gains the
 * new id, and every custom role, user and role assignment survives unchanged.
 * Ids added to the catalogue later are new to this database too, so nothing here
 * depends on how many there are.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-memory-upgrade-"));
const dbPath = path.join(dir, "pre-change.db");
process.env.TARGET_SERVER_DB = dbPath;
process.env.TARGET_CONTROL_DB = path.join(dir, "control.db");

const db = await import("../db.mjs");

const NEW_ID = "client.memory.edit";

/** The 60 catalogue ids on main before this change (d9ad632), in catalogue order. */
const PRE_CHANGE_PERMISSIONS = Object.freeze([
	"activity.read",
	"activity.read.own",
	"users.read",
	"users.manage",
	"devices.link",
	"devices.manage",
	"templates.read",
	"templates.create",
	"templates.edit",
	"templates.delete",
	"templates.import",
	"templates.export",
	"tcp-tools.read",
	"tcp-tools.create",
	"tcp-tools.edit",
	"tcp-tools.delete",
	"tcp-tools.import",
	"tcp-tools.export",
	"rci.read",
	"rci.create",
	"rci.edit",
	"rci.delete",
	"rci.import",
	"rci.export",
	"pricing.read",
	"pricing.edit",
	"pricing.import",
	"pricing.export",
	"telemetry.read",
	"telemetry.write",
	"client.read",
	"client.workflows.create",
	"client.workflows.steps.add",
	"client.workflows.steps.edit",
	"client.workflows.manage",
	"client.workflows.execute",
	"client.templates.create",
	"client.templates.edit",
	"client.templates.delete",
	"client.templates.import",
	"client.templates.export",
	"client.templates.sync",
	"client.tcp-tools.create",
	"client.tcp-tools.edit",
	"client.tcp-tools.delete",
	"client.tcp-tools.import",
	"client.tcp-tools.export",
	"client.tcp-tools.sync",
	"client.rci.create",
	"client.rci.edit",
	"client.rci.delete",
	"client.rci.import",
	"client.rci.export",
	"client.rci.sync",
	"client.pipelines.create",
	"client.pipelines.edit",
	"client.pipelines.delete",
	"client.pipelines.import",
	"client.pipelines.export",
	"client.pipelines.sync",
]);

const permissionCheckSql = (ids) => ids.map((id) => `'${id}'`).join(", ");
const tableSql = (handle) =>
	handle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_role_permissions'").get().sql;

// 1. A full database built by the current code, with custom roles and users on each kind of role.
db.open(dbPath);
const reviewer = db.createRole({
	name: "Legacy reviewer",
	permissions: ["client.read", "client.workflows.execute", "client.pipelines.sync"],
});
const viewer = db.createRole({ name: "Legacy viewer", permissions: ["activity.read.own"] });
const everythingBefore = db.createRole({ name: "Legacy every old permission", permissions: [...PRE_CHANGE_PERMISSIONS] });
const empty = db.createRole({ name: "Legacy empty", permissions: [] });
db.createAuthUser({ email: "upgrade-admin@example.test" });
db.createAuthUser({ email: "upgrade-reviewer@example.test", roleId: reviewer.id });
db.createAuthUser({ email: "upgrade-viewer@example.test", roleId: viewer.id });
db.createAuthUser({ email: "upgrade-everything@example.test", roleId: everythingBefore.id });
db.createAuthUser({ email: "upgrade-none@example.test", roleId: db.NONE_ROLE_ID });
db.closeOrgDbByPath(dbPath);

// 2. Put the RBAC tables back in the state main left them in: the CHECK lists the
//    60 old ids only and the administrator holds no other id.
const raw = new DatabaseSync(dbPath);
raw.exec("BEGIN IMMEDIATE");
const keptRows = raw
	.prepare("SELECT role_id, permission FROM auth_role_permissions")
	.all()
	.filter((row) => PRE_CHANGE_PERMISSIONS.includes(row.permission));
raw.exec(`
	DROP TABLE auth_role_permissions;
	CREATE TABLE auth_role_permissions (
		role_id     TEXT NOT NULL,
		permission  TEXT NOT NULL CHECK (permission IN (${permissionCheckSql(PRE_CHANGE_PERMISSIONS)})),
		PRIMARY KEY (role_id, permission)
	);
	CREATE INDEX IF NOT EXISTS idx_auth_role_permissions_role ON auth_role_permissions(role_id);
`);
const insertRaw = raw.prepare("INSERT INTO auth_role_permissions (role_id, permission) VALUES (?, ?)");
for (const { role_id, permission } of keptRows) insertRaw.run(role_id, permission);
raw.exec("COMMIT");

const before = {
	sql: tableSql(raw),
	adminPermissions: raw
		.prepare("SELECT permission FROM auth_role_permissions WHERE role_id = ? ORDER BY permission")
		.all(db.ADMIN_ROLE_ID)
		.map((row) => row.permission),
	rejectsNewId: (() => {
		try {
			raw.prepare("INSERT INTO auth_role_permissions (role_id, permission) VALUES (?, ?)").run(db.ADMIN_ROLE_ID, NEW_ID);
			return false;
		} catch (error) {
			return /CHECK|constraint/i.test(String(error.message));
		}
	})(),
	roles: raw.prepare("SELECT id, name, is_system FROM auth_roles ORDER BY id").all().map((row) => ({ ...row })),
	users: raw.prepare("SELECT id, email, role FROM auth_users ORDER BY id").all().map((row) => ({ ...row })),
	rolePermissions: Object.fromEntries(
		raw
			.prepare("SELECT id FROM auth_roles ORDER BY id")
			.all()
			.map(({ id }) => [
				id,
				raw
					.prepare("SELECT permission FROM auth_role_permissions WHERE role_id = ? ORDER BY permission")
					.all(id)
					.map((row) => row.permission),
			]),
	),
	rowCount: raw.prepare("SELECT COUNT(*) AS n FROM auth_role_permissions").get().n,
};
raw.close();

// 3. Boot the new code on that file, with no migration script.
db.open(dbPath);

const customRoleIds = [reviewer.id, viewer.id, everythingBefore.id, empty.id];

test("the fixture is the pre-change state: old CHECK without the id and an administrator without it", () => {
	assert.equal(PRE_CHANGE_PERMISSIONS.length, 60);
	assert.equal(before.sql.includes(`'${NEW_ID}'`), false);
	assert.ok(PRE_CHANGE_PERMISSIONS.every((id) => before.sql.includes(`'${id}'`)));
	assert.deepEqual(before.adminPermissions, [...PRE_CHANGE_PERMISSIONS].sort());
	assert.equal(before.rejectsNewId, true);
	assert.deepEqual(before.rolePermissions[everythingBefore.id], [...PRE_CHANGE_PERMISSIONS].sort());
	assert.deepEqual(before.rolePermissions[empty.id], []);
	assert.equal(before.users.length >= 5, true);
});

test("the catalogue adds client.memory.edit: no pre-change id was renamed or removed", () => {
	for (const id of PRE_CHANGE_PERMISSIONS) assert.ok(db.PERMISSIONS.includes(id), `${id} was removed or renamed`);
	assert.equal(PRE_CHANGE_PERMISSIONS.includes(NEW_ID), false);
	assert.ok(db.PERMISSIONS.includes(NEW_ID));
});

test("after boot the CHECK accepts client.memory.edit and the administrator holds it", () => {
	const sql = tableSql(db.open());
	assert.ok(sql.includes(`'${NEW_ID}'`));
	assert.ok(db.PERMISSIONS.every((id) => sql.includes(`'${id}'`)));
	const admin = db.getRoleById(db.ADMIN_ROLE_ID);
	assert.ok(admin.permissions.includes(NEW_ID));
	assert.deepEqual(admin.permissions, [...db.PERMISSIONS].sort());
	// The administrator is the only role that received it.
	assert.deepEqual(
		db
			.open()
			.prepare("SELECT role_id FROM auth_role_permissions WHERE permission = ?")
			.all(NEW_ID)
			.map((row) => row.role_id),
		[db.ADMIN_ROLE_ID],
	);
	const total = db.open().prepare("SELECT COUNT(*) AS n FROM auth_role_permissions").get().n;
	// Only the administrator gained rows: one per id that is new since the old database.
	assert.equal(total, before.rowCount + db.PERMISSIONS.length - PRE_CHANGE_PERMISSIONS.length);
});

test("after boot custom roles and the none role keep exactly the permissions they had", () => {
	for (const id of customRoleIds) {
		const role = db.getRoleById(id);
		assert.ok(role, `role ${id} lost`);
		assert.deepEqual(role.permissions, before.rolePermissions[id], `role ${role.name} changed`);
		assert.equal(role.permissions.includes(NEW_ID), false);
	}
	assert.deepEqual(db.getRoleById(db.NONE_ROLE_ID).permissions, []);
	for (const [id, permissions] of Object.entries(before.rolePermissions)) {
		if (id === db.ADMIN_ROLE_ID) continue;
		assert.deepEqual(db.getRoleById(id).permissions, permissions, `role ${id} changed`);
	}
});

test("after boot no role, user or role assignment is lost", () => {
	const roles = db.open().prepare("SELECT id, name, is_system FROM auth_roles ORDER BY id").all().map((row) => ({ ...row }));
	assert.deepEqual(roles, before.roles);
	const users = db.open().prepare("SELECT id, email, role FROM auth_users ORDER BY id").all().map((row) => ({ ...row }));
	assert.deepEqual(users, before.users);
	for (const user of before.users) {
		assert.equal(db.getAuthUserById(user.id).role, user.role, `${user.email} lost its role`);
	}
	const byEmail = Object.fromEntries(before.users.map((user) => [user.email, user.role]));
	assert.equal(byEmail["upgrade-admin@example.test"], db.ADMIN_ROLE_ID);
	assert.equal(byEmail["upgrade-reviewer@example.test"], reviewer.id);
	assert.equal(byEmail["upgrade-everything@example.test"], everythingBefore.id);
	assert.equal(byEmail["upgrade-none@example.test"], db.NONE_ROLE_ID);
});

test("after boot any role can be given client.memory.edit or have it removed", () => {
	const granted = db.updateRole(viewer.id, { name: "Legacy viewer", permissions: ["activity.read.own", NEW_ID] });
	assert.deepEqual(granted.permissions, ["activity.read.own", NEW_ID]);
	const removed = db.updateRole(viewer.id, { name: "Legacy viewer", permissions: ["activity.read.own"] });
	assert.deepEqual(removed.permissions, ["activity.read.own"]);
	const created = db.createRole({ name: "Memory editor", permissions: ["client.read", NEW_ID] });
	assert.deepEqual(created.permissions, [NEW_ID, "client.read"]);
	assert.equal(db.deleteRole(created.id), true);
});

test("a second boot changes nothing", () => {
	const snapshot = () => ({
		sql: tableSql(db.open()),
		rows: db
			.open()
			.prepare("SELECT role_id, permission FROM auth_role_permissions ORDER BY role_id, permission")
			.all()
			.map((row) => ({ ...row })),
		users: db.open().prepare("SELECT id, email, role FROM auth_users ORDER BY id").all().map((row) => ({ ...row })),
	});
	const first = snapshot();
	db.closeOrgDbByPath(dbPath);
	db.open(dbPath);
	assert.deepEqual(snapshot(), first);
});
