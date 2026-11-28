/**
 * Source-reading checks for Agent Resources, Users, Remote control and
 * Settings on phones (≤ 640px): the users list as cards with its role select,
 * the stacked invite form, full-width modal sheets, secondary tables in a
 * scrolling wrapper and the stacked remote step form. Style of
 * pricing-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const css = read("../ui/src/styles/global.css");
const tabsCss = css.slice(css.indexOf("/* --- Agent Resources, Users, Remote control and Settings on phones"));
const users = read("../ui/src/components/UsersPanel.tsx");

test("the phone rules for the other tabs live in one 640px block", () => {
	assert.ok(tabsCss.length > 0);
	assert.match(tabsCss, /^\/\* --- Agent Resources[\s\S]*?\*\/\n@media \(max-width: 640px\) \{/);
});

test("users list renders labelled cards on phones, role select included", () => {
	assert.match(users, /<table className="users-table table-cards">/);
	for (const label of ["Email", "Status", "Role", "Created", "Last login", "Actions"]) {
		assert.match(users, new RegExp(`<td data-label="${label}"`), `cell label ${label}`);
	}
	// The role select stays a real select inside its card cell.
	assert.match(users, /<td data-label="Role">\s*<select\s+className="input"\s+aria-label=\{`Role for \$\{u\.email\}`\}/);
	assert.match(tabsCss, /\.table-cards, \.table-cards tbody, \.table-cards tr, \.table-cards td \{ display: block; width: 100%; \}/);
	assert.match(tabsCss, /\.table-cards td::before \{[^}]*content: attr\(data-label\)/);
	assert.match(tabsCss, /\.table-cards td \.input \{ min-width: 0; \}/);
});

test("invite form stacks inside its panel on phones", () => {
	assert.match(users, /<form onSubmit=\{onInvite\} className="users-invite">/);
	assert.match(tabsCss, /\.users-invite \{ flex-direction: column; align-items: stretch; \}/);
	assert.match(tabsCss, /\.users-invite \.input \{ flex: none; width: 100%; min-width: 0; \}/);
	assert.match(tabsCss, /\.users-invite \.btn \{ width: 100%; \}/);
});

test("modals become full-width sheets with reachable actions on phones", () => {
	assert.match(tabsCss, /\.modal-backdrop \{ align-items: flex-end; padding: 0; \}/);
	assert.match(tabsCss, /\.modal \{[^}]*max-width: none;[^}]*max-height: 100dvh;/);
	assert.match(tabsCss, /\.modal-body \{[^}]*min-height: 0;/);
	assert.match(tabsCss, /\.modal-footer \{ flex-wrap: wrap;/);
	// The footer sits outside the scrolling body, so its actions stay on screen.
	const modal = read("../ui/src/components/Modal.tsx");
	assert.match(modal, /\{children \? <div className="modal-body">\{children\}<\/div> : null\}\s*\{footer \? <div className="modal-footer">/);
});

test("secondary tables scroll inside a wrapper with overflow-x auto", () => {
	const wrapped = {
		"SyncClientsPanel.tsx": 1,
		"DevicesPanel.tsx": 1,
		"RemoteWorkflowsPanel.tsx": 1,
		"SeriesView.tsx": 1,
		"OrganizationsPanel.tsx": 1,
		"PricingPanel.tsx": 2,
	};
	for (const [file, count] of Object.entries(wrapped)) {
		const src = read(`../ui/src/components/${file}`);
		const tables = src.match(/<table\b/g) ?? [];
		const inWrapper = src.match(/<div className="table-scroll">\s*<table\b/g) ?? [];
		assert.equal(tables.length, count, `${file} table count`);
		assert.equal(inWrapper.length, count, `${file}: every table sits in .table-scroll`);
	}
	assert.match(css, /\.table-scroll \{[^}]*overflow-x: auto;/);
});

test("the remote workflow step form stacks its fields on phones", () => {
	assert.match(tabsCss, /\.sync-step-form__grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
	assert.match(tabsCss, /\.sync-step-form__toggles \{ flex-direction: column;/);
	assert.match(tabsCss, /\.sync-step-form__actions \{ flex-wrap: wrap; \}/);
	assert.match(tabsCss, /\.sync-create-row \{ flex-direction: column; align-items: stretch; \}/);
	assert.match(css, /@media \(max-width: 640px\) \{\s*\.recovery-fields \{ grid-template-columns: 1fr; \}/);
});

test("QA fixes: card badges keep their size, role rows stack the same way, check hints have a gap", () => {
	assert.match(tabsCss, /\.table-cards td \.badge \{ justify-self: start;/);
	assert.match(tabsCss, /\.users-role-row \{ flex-direction: column; align-items: stretch; \}/);
	assert.match(css, /\.users-check \.hint \{ margin-left: var\(--space-2\); \}/);
});
