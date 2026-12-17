/**
 * Source-reading checks for the Activity tab on phones (≤ 640px): the Filters
 * toggle with its active count, KPI tiles in two columns, workflow cards (the
 * desktop table keeps its columns), the detail brought into view with a Back
 * control, and the instances / bars / feed rules that keep the page at the
 * viewport width. Style of pricing-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const css = read("../ui/src/styles/global.css");
const app = read("../ui/src/App.tsx");
const filterBar = read("../ui/src/components/FilterBar.tsx");
const table = read("../ui/src/components/WorkflowsTable.tsx");
const instances = read("../ui/src/components/InstancesTable.tsx");
const activityCss = css.slice(css.indexOf("/* --- Activity tab on phones"));

test("filters fold behind a Filters toggle with aria-expanded and an active count on phones", () => {
	assert.match(filterBar, /const phone = useMediaQuery\(PHONE_QUERY\)/);
	assert.match(filterBar, /className="filters-toggle"/);
	assert.match(filterBar, /aria-expanded=\{open\}/);
	assert.match(filterBar, /aria-controls=\{bodyId\}/);
	assert.match(filterBar, /`\$\{activeCount\} active`/);
	assert.match(filterBar, /<div className="filters" id=\{bodyId\} hidden=\{phone && !open\}>/);
	// Desktop keeps its heading and every filter, Clear filters included.
	assert.match(filterBar, /<h2>Filters<\/h2>/);
	assert.match(filterBar, /Clear filters/);
	assert.match(css, /\.filters\[hidden\] \{ display: none; \}/);
});

test("activeFilterCount counts each narrowing filter once", async () => {
	const { stripTypeScriptTypes } = await import("node:module");
	const src = filterBar.slice(filterBar.indexOf("export function activeFilterCount"), filterBar.indexOf("export function FilterBar"));
	const js = stripTypeScriptTypes(src).replace("export function", "function");
	const activeFilterCount = new Function(`${js}; return activeFilterCount;`)();
	const empty = { range: "all", from: "", to: "", user: "", instance: "", workflow: "", kind: "", agent: "", sandbox: "" };
	assert.equal(activeFilterCount(empty), 0);
	assert.equal(activeFilterCount({ ...empty, instance: "i-1", kind: "step.finished" }), 2);
	assert.equal(activeFilterCount({ ...empty, range: "custom", from: "2026-01-01T00:00", to: "2026-01-02T00:00" }), 1);
});

test("KPI tiles use a two-column grid at the phone breakpoint", () => {
	assert.match(activityCss, /@media \(max-width: 640px\) \{[\s\S]*\.kpis \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
	assert.match(activityCss, /\.kpis > \.kpi, \.kpis > \.kpi:nth-child\(n\+5\) \{ grid-column: auto; \}/);
});

test("workflows render as labelled cards on phones; the desktop table keeps its columns", () => {
	assert.match(table, /const COLUMNS = \["Workflow", "Target", "User", "Agent", "Sandbox", "Status", "Steps", "Tokens \(in \/ out\)", "Est\. cost", "Last activity"\]/);
	assert.match(table, /phone \? \(\s*<ul className="wf-cards"/);
	assert.match(table, /<table className="wf-table">/);
	const cards = table.slice(table.indexOf('<ul className="wf-cards"'), table.indexOf('<table className="wf-table">'));
	for (const label of ["Status", "User", "Agent", "Sandbox", "Steps", "Tokens (in / out)", "Est. cost", "Last activity"]) {
		assert.ok(cards.includes(`<dt>${label}</dt>`), `card label ${label}`);
	}
	assert.match(cards, /\{w\.name\}/);
	assert.match(cards, /shortId\(w\.workflowId\)/);
	assert.match(cards, /<StatusBadge status=\{w\.status\} \/>/);
	assert.match(cards, /<StepsProgress workflow=\{w\} \/>/);
	assert.match(cards, /aria-expanded=\{selected\}/);
	assert.match(css, /\.wf-card-item__open \{[^}]*overflow-wrap: anywhere/);
});

test("selecting a workflow brings its detail into view, with Back to workflows on phones", () => {
	assert.match(app, /setScrollTarget\(id \? "detail" : phone \? "list" : null\)/);
	assert.match(app, /scrollIntoView\(\{ behavior: reduceMotion \? "auto" : "smooth", block: "start" \}\)/);
	assert.match(app, /className="panel wf-list" ref=\{listPanelRef\} hidden=\{phone && Boolean\(filters\.workflow\)\}/);
	assert.match(app, /className="panel wf-detail" ref=\{detailPanelRef\}/);
	assert.match(app, /className="btn wf-back" onClick=\{\(\) => selectWorkflow\(""\)\}/);
	assert.match(app, /Back to workflows/);
	assert.match(css, /\.wf-list, \.wf-detail \{ scroll-margin-top:/);
});

test("canvas, instances, bars and feed stay inside the viewport on phones", () => {
	// The canvas pans inside its own viewport.
	assert.match(css, /\.wf-viewport \{\s*position: relative; overflow: auto;/);
	assert.match(activityCss, /\.wf-viewport \{ max-width: 100%; \}/);
	// Instances scroll inside a bordered wrapper.
	assert.match(instances, /<div className="table-scroll">\s*<table>/);
	assert.match(activityCss, /\.table-scroll \{[^}]*overflow-x: auto;/);
	// Events by kind / client versions and the live feed.
	assert.match(activityCss, /\.bar-row \{ grid-template-columns: minmax\(0, 9rem\) minmax\(2\.5rem, 1fr\) auto;/);
	assert.match(activityCss, /\.event \{ grid-template-columns: 4rem minmax\(0, 1fr\);/);
	assert.match(activityCss, /\.event \.body \{ min-width: 0; overflow-wrap: anywhere; \}/);
});

test("QA fixes: combobox filters are touch-sized, sub-tabs form an even grid, bars draw their fill", () => {
	// The User and Workflow filters are comboboxes, not .input: they need the same 40px / 16px rule.
	assert.match(css, /\.input, \.select, \.combobox-input \{ min-height: 2\.5rem; font-size: 1rem; \}/);
	assert.match(css, /\.combobox-option \{ min-height: 2\.5rem;/);
	// All / Scheduled / Scheduled runs / Archived: 2 x 2, no button alone on a stretched row.
	assert.match(activityCss, /\.schedule-filters \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
	assert.doesNotMatch(activityCss, /\.schedule-filters \.btn \{ flex: 1 1 auto; \}/);
	// The fill is a <span>: without display:block its width is ignored and every bar looks empty.
	assert.match(css, /\.bar-fill \{ display: block; height: 100%;/);
});
