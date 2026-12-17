import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

/**
 * A database created before client.targets.manage existed upgrades by itself on
 * boot: the auth_role_permissions CHECK is rebuilt, the administrator gains the
 * new id, and every custom role and role assignment survives unchanged.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-targets-upgrade-"));
const dbPath = path.join(dir, "pre-change.db");
process.env.TARGET_SERVER_DB = dbPath;
process.env.TARGET_CONTROL_DB = path.join(dir, "control.db");

const db = await import("../db.mjs");

const NEW_ID = "client.targets.manage";
const OLD_PERMISSIONS = db.PERMISSIONS.filter((id) => id !== NEW_ID);

const all = (handle, sql) => handle.prepare(sql).all().map((row) => ({ ...row }));
const snapshot = (handle) => ({
	sql: handle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_role_permissions'").get().sql,
	grants: all(handle, "SELECT role_id, permission FROM auth_role_permissions ORDER BY role_id, permission"),
	roles: all(handle, "SELECT id, name, is_system FROM auth_roles ORDER BY id"),
	users: all(handle, "SELECT id, email, role FROM auth_users ORDER BY id"),
});

// 1. A full database built by the current code, with custom roles and users on them.
//    "Legacy manager" holds client.workflows.manage, the closest old permission.
db.open(dbPath);
const manager = db.createRole({ name: "Legacy manager", permissions: ["client.read", "client.workflows.manage", "client.memory.edit"] });
const everythingOld = db.createRole({ name: "Legacy every old permission", permissions: OLD_PERMISSIONS });
const empty = db.createRole({ name: "Legacy empty", permissions: [] });
db.createAuthUser({ email: "upgrade-admin@example.test" });
db.createAuthUser({ email: "upgrade-manager@example.test", roleId: manager.id });
db.createAuthUser({ email: "upgrade-everything@example.test", roleId: everythingOld.id });
db.createAuthUser({ email: "upgrade-none@example.test", roleId: db.NONE_ROLE_ID });
// The boot also gives the workflow-manage role its step permissions: settle that first,
// so any change seen later comes from the new id.
db.closeOrgDbByPath(dbPath);
db.open(dbPath);
db.closeOrgDbByPath(dbPath);

// 2. Put the permission table back in its old state: a CHECK without the new id and
//    an administrator who does not hold it.
const raw = new DatabaseSync(dbPath);
const oldGrants = all(raw, "SELECT role_id, permission FROM auth_role_permissions").filter((row) => row.permission !== NEW_ID);
raw.exec(`
	BEGIN IMMEDIATE;
	DROP TABLE auth_role_permissions;
	CREATE TABLE auth_role_permissions (
		role_id     TEXT NOT NULL,
		permission  TEXT NOT NULL CHECK (permission IN (${OLD_PERMISSIONS.map((id) => `'${id}'`).join(", ")})),
		PRIMARY KEY (role_id, permission)
	);
`);
const insertRaw = raw.prepare("INSERT INTO auth_role_permissions (role_id, permission) VALUES (?, ?)");
for (const { role_id, permission } of oldGrants) insertRaw.run(role_id, permission);
raw.exec("COMMIT");
const before = snapshot(raw);
let oldCheckError = null;
try {
	insertRaw.run(db.ADMIN_ROLE_ID, NEW_ID);
} catch (error) {
	oldCheckError = error;
}
raw.close();

// 3. Boot the new code on that file, with no migration script.
db.open(dbPath);

test("the fixture is the pre-change state: the CHECK refuses the id and nobody holds it", () => {
	assert.equal(db.PERMISSIONS.length, OLD_PERMISSIONS.length + 1);
	assert.equal(before.sql.includes(`'${NEW_ID}'`), false);
	assert.match(String(oldCheckError?.message), /CHECK constraint/i);
	assert.deepEqual(
		before.grants.filter((row) => row.role_id === db.ADMIN_ROLE_ID).map((row) => row.permission),
		[...OLD_PERMISSIONS].sort(),
	);
});

test("after boot the CHECK lists the whole catalogue and only the administrator gained client.targets.manage", () => {
	const now = snapshot(db.open());
	for (const id of db.PERMISSIONS) assert.ok(now.sql.includes(`'${id}'`), `the CHECK lacks ${id}`);
	assert.deepEqual(db.getRoleById(db.ADMIN_ROLE_ID).permissions, [...db.PERMISSIONS].sort());
	assert.deepEqual(now.grants.filter((row) => row.permission === NEW_ID), [{ role_id: db.ADMIN_ROLE_ID, permission: NEW_ID }]);
	// Every other grant, of every role, is exactly what it was.
	assert.deepEqual(now.grants.filter((row) => row.permission !== NEW_ID), before.grants);
});

test("after boot custom roles, users and role assignments are unchanged", () => {
	const now = snapshot(db.open());
	assert.deepEqual(now.roles, before.roles);
	assert.deepEqual(now.users, before.users);
	for (const { id } of [manager, everythingOld, empty]) {
		assert.deepEqual(
			db.getRoleById(id).permissions,
			before.grants.filter((row) => row.role_id === id).map((row) => row.permission),
		);
	}
	assert.deepEqual(db.getRoleById(db.NONE_ROLE_ID).permissions, []);
});

test("a second boot changes nothing", () => {
	const first = snapshot(db.open());
	db.closeOrgDbByPath(dbPath);
	assert.deepEqual(snapshot(db.open(dbPath)), first);
});

test("after the upgrade a custom role can be given client.targets.manage and lose it", () => {
	const granted = db.updateRole(empty.id, { name: "Legacy empty", permissions: ["client.read", NEW_ID] });
	assert.deepEqual(granted.permissions, ["client.read", NEW_ID]);
	const removed = db.updateRole(empty.id, { name: "Legacy empty", permissions: [] });
	assert.deepEqual(removed.permissions, []);
});
