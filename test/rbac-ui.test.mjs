import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

test("role editor groups catalog by Server and Client with select-all", () => {
	const source = read("../ui/src/components/UsersPanel.tsx");
	assert.match(source, /resolvePermissionCatalog/);
	assert.match(source, /label: "Server"/);
	assert.match(source, /label: "Client"/);
	assert.match(source, /Select all/);
	assert.doesNotMatch(source, /catalogPermissionEntries/);
});

test("the fallback catalog has client.memory.edit and client.targets.manage right after the client.pipelines entries", () => {
	const source = read("../ui/src/api/permissions.ts");
	const entries = [...source.matchAll(/\{ id: "([^"]+)", label: "([^"]+)", description: "([^"]+)" \}/g)].map(
		([, id, label, description]) => ({ id, label, description }),
	);
	const at = entries.findIndex((entry) => entry.id === "client.memory.edit");
	assert.deepEqual(entries[at], {
		id: "client.memory.edit",
		label: "Edit workflow memory",
		description: "Edit the workflow memory of a connected Target hub (Catalog → Memory and the MCP tool update_memory).",
	});
	assert.equal(entries[at - 1].id, "client.pipelines.sync");
	assert.deepEqual(entries[at + 1], {
		id: "client.targets.manage",
		label: "Manage Targets",
		description:
			"Create and edit Targets, their milestones and workflow links on a connected Target hub, and pause or resume their planner.",
	});
});

test("the role editor renders whatever groups the catalog sends, with no list of its own", () => {
	const source = read("../ui/src/components/UsersPanel.tsx");
	assert.match(source, /groups=\{resolvePermissionCatalog\(roleCatalog \?\? catalog\)\}/);
	assert.match(source, /groups\.filter\(\(group\) => group\.scope === scope\.id\)/);
	for (const field of ["group.label", "group.description", "permission.label", "permission.description"]) {
		assert.ok(source.includes(`{${field}}`), field);
	}
	assert.doesNotMatch(source, /"(client|server)\.[a-z-]+/);
});

test("system roles open read-only, so Administrator's permissions can be seen but not changed", () => {
	const source = read("../ui/src/components/UsersPanel.tsx");
	assert.match(source, /readOnly: role\.isSystem/);
	assert.match(source, /\{role\.isSystem \? "View" : "Edit"\}/);
	assert.match(source, /if \(!roleDraft \|\| roleDraft\.readOnly\) return;/);
	assert.match(source, /\{roleDraft\.readOnly \? null : \(\s*<button[^\n]*Save role<\/button>/);
	assert.equal(source.match(/disabled=\{readOnly\}/g)?.length, 2, "group and permission checkboxes");
});

test("remote workflow actions are independently gated", () => {
	const app = read("../ui/src/App.tsx");
	assert.match(app, /activity\.read/);
	assert.match(app, /activity\.read\.own/);
	assert.match(app, /users\.manage/);
	assert.match(app, /client\.read/);
	assert.match(app, /devices\.manage/);
	assert.match(app, /client\.workflows\.create/);
	assert.match(app, /client\.workflows\.steps\.add/);
	assert.match(app, /client\.workflows\.steps\.edit/);
	assert.match(app, /client\.workflows\.execute/);
	assert.doesNotMatch(app, /remote\.templates\.manage/);
	assert.doesNotMatch(app, /"remote\.(read|workflows|templates|tcp-tools|rci)/);

	const workflows = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(workflows, /permissions\.create/);
	assert.match(workflows, /permissions\.addStep/);
	assert.match(workflows, /permissions\.editStep/);
	assert.match(workflows, /permissions\.execute/);
	assert.match(workflows, /permissions\.manage/);
	assert.match(workflows, /Create remote workflow/);
	assert.match(workflows, /\+ Add step/);
	assert.match(workflows, /Start from template/);
	assert.match(workflows, /No template — start empty/);
	assert.match(workflows, /Append a template's steps/);
	assert.match(workflows, /appendRemoteTemplate/);
	assert.match(workflows, /setRemoteWorkflowTcps/);
	assert.match(workflows, /setRemoteWorkflowResourceSets/);
	assert.match(workflows, /title="TCP"/);
	assert.match(workflows, /title="RCI"/);
	assert.match(app, /templatesRead: can\("templates\.read"\)/);
	assert.match(app, /tcpRead: can\("tcp-tools\.read"\)/);
	assert.match(app, /rciRead: can\("rci\.read"\)/);
});

test("Agent Resources tab is gated on server catalog read permissions", () => {
	const app = read("../ui/src/App.tsx");
	assert.match(app, /type DashboardTab = "activity" \| "targets" \| "users" \| "remote" \| "library"/);
	assert.match(app, /templates\.read/);
	assert.match(app, /tcp-tools\.read/);
	assert.match(app, /rci\.read/);
	assert.match(app, /canLibrary/);
	assert.match(app, /setTab\("library"\)/);
	assert.match(app, /<LibraryPanel user=\{user\} \/>/);
	assert.match(app, /\{canLibrary \? <button/);
	assert.match(app, />\s*Agent Resources\s*</);
	assert.match(app, /page-title">Agent Resources</);
	assert.doesNotMatch(app, />Library</);
	const panel = read("../ui/src/components/LibraryPanel.tsx");
	assert.match(panel, /<h2>Agent Resources<\/h2>/);
	assert.match(panel, /aria-label="Agent Resources catalogs"/);
	assert.match(panel, />\s*Templates\s*</);
	assert.match(panel, />\s*TCP tools\s*</);
	assert.match(panel, />\s*RCI\s*</);
	assert.doesNotMatch(panel, />Library</);
});

test("superuser dashboard shows an Organizations tab with a create form", () => {
	const app = read("../ui/src/App.tsx");
	assert.match(app, /user\.superuser/);
	assert.match(app, /OrganizationsPanel/);
	assert.match(app, />\s*Organizations\s*</);
	const panel = read("../ui/src/components/OrganizationsPanel.tsx");
	assert.match(panel, /Create organization/);
	assert.match(panel, /admin_email/);
	assert.match(panel, /Resend invite/);
	assert.match(panel, /Password setup link/);
	assert.match(panel, /<Modal/);
	assert.match(panel, /<Field/);
});

test("Agent Resources editors pick catalog sync roles", () => {
	const catalog = read("../ui/src/api/catalog.ts");
	assert.match(catalog, /\/api\/catalog\/sync-roles/);
	assert.match(catalog, /syncRoleIds/);
	assert.match(catalog, /listCatalogSyncRoles/);

	const types = read("../ui/src/api/types.ts");
	assert.match(types, /syncRoleIds\?: string\[\]/);
	assert.match(types, /export interface CatalogSyncRole/);

	const picker = read("../ui/src/components/SyncRolesPicker.tsx");
	assert.match(picker, /Roles that can sync this resource/);
	assert.match(picker, /Administrators can always sync/);
	assert.match(picker, /Sync: admins only/);
	assert.match(picker, /users-check--disabled/);

	for (const file of ["TemplatesPanel.tsx", "TcpPacksPanel.tsx", "ResourceSetsPanel.tsx"]) {
		const source = read(`../ui/src/components/${file}`);
		assert.match(source, /syncRoleIds/, file);
		assert.match(source, /SyncRolesPicker/, file);
		assert.match(source, /syncRolesCardMeta/, file);
		assert.match(source, /client\.(templates|tcp-tools|rci)\.sync/, file);
	}
});
