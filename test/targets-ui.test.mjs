/**
 * The read-only Targets tab: its pure rules (ui/src/lib/targets.ts), how the Target
 * events read in the feed, and source-reading checks of the tab, the table, the
 * detail and the links between Activity and Targets. Style of pricing-ui.test.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { badgeClass, kindLabel, KIND_INFO } from "../ui/src/api/kinds.ts";
import { summarizeEvent } from "../ui/src/lib/eventSummary.ts";
import { matchesTargetFilter, milestoneProgress, TARGET_FILTERS, targetReleases, targetTotals } from "../ui/src/lib/targets.ts";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const app = read("../ui/src/App.tsx");
const table = read("../ui/src/components/TargetsTable.tsx");
const detail = read("../ui/src/components/TargetDetail.tsx");
const links = read("../ui/src/components/TargetLink.tsx");
const workflows = read("../ui/src/components/WorkflowsTable.tsx");
const workflowDetail = read("../ui/src/components/WorkflowDetail.tsx");
const css = read("../ui/src/styles/global.css");

const target = (displayStatus, statuses = [], estCost = null) => ({
	displayStatus,
	estCost,
	milestones: statuses.map((status, i) => ({ position: i + 1, title: `M${i + 1}`, status })),
});

// --- Rules ------------------------------------------------------------------------

test("the four filters read the display status, so a paused Target is not active", () => {
	assert.deepEqual(TARGET_FILTERS.map((f) => [f.id, f.label]), [["all", "All"], ["active", "Active"], ["paused", "Paused"], ["achieved", "Achieved"]]);
	const all = ["active", "paused", "achieved", "draft", "abandoned"].map((status) => target(status));
	const kept = (filter) => all.filter((t) => matchesTargetFilter(t, filter)).map((t) => t.displayStatus);
	assert.equal(kept("all").length, 5);
	for (const status of ["active", "paused", "achieved"]) assert.deepEqual(kept(status), [status]);
});

test("a skipped milestone counts in neither side of the progress, as on the hub", () => {
	const { counted, done, total } = milestoneProgress(target("active", ["done", "skipped", "running", "done", "planned"]).milestones);
	assert.deepEqual([done, total, counted.map((m) => m.position)], [2, 4, [1, 3, 4, 5]]);
	assert.deepEqual(milestoneProgress([]), { counted: [], done: 0, total: 0 });
});

test("the KPI row adds up every Target, and an unpriced fleet costs null, not zero", () => {
	const targets = [target("active", ["done", "running"], 2.5), target("paused", ["done", "skipped"], null), target("achieved", ["done"], 1)];
	assert.deepEqual(targetTotals(targets), { targets: 3, active: 1, milestonesDone: 3, milestones: 4, estCost: 3.5 });
	assert.equal(targetTotals([target("active")]).estCost, null);
});

test("the cost tooltip says unpriced usage is left out, instead of claiming to match Activity", () => {
	assert.match(table, /Usage with no pricing rule is not included: Activity marks those workflows with >= or -\./);
	assert.doesNotMatch(table, /as Activity shows them/);
});

test("releases are listed newest first, only from milestones that have one", () => {
	const milestone = (position, createdAt) => ({ position, release: createdAt === undefined ? null : { version: `v${position}`, tag: null, createdAt } });
	const list = targetReleases([milestone(1, "2026-12-01T00:00:00Z"), milestone(2, undefined), milestone(3, null), milestone(4, "2026-12-09T00:00:00Z")]);
	assert.deepEqual(list.map((r) => r.release.version), ["v4", "v1", "v3"]);
});

// --- Event labels -----------------------------------------------------------------

test("the three Target events have a label, an explanation and a tone", () => {
	assert.deepEqual(["target.snapshot", "target.log", "target.removed"].map(kindLabel), ["Target snapshot", "Target log entry", "Target removed"]);
	for (const kind of ["target.snapshot", "target.log", "target.removed"]) {
		assert.ok(KIND_INFO[kind].tip.length > 20, kind);
		assert.equal(badgeClass(kind), "badge badge--info");
	}
});

test("the event feed reads the Target events as prose", () => {
	const milestones = [{ status: "done" }, { status: "running" }, { status: "skipped" }];
	const snapshot = summarizeEvent("target.snapshot", { target_id: "t1", name: "Main", status: "active", planner_paused: true, goal: "The goal", done_criteria: "x", milestones });
	assert.deepEqual([snapshot.headline, snapshot.tone, snapshot.text], ['"Main" · paused · 1 of 2 milestones done', "warn", "The goal"]);
	const log = summarizeEvent("target.log", { target_id: "t1", milestone_id: null, kind: "fail", message: "It broke" });
	assert.deepEqual([log.headline, log.tone, log.text], ["Target log · fail", "danger", "It broke"]);
	assert.equal(summarizeEvent("target.removed", { target_id: "t1" }).headline, "Target removed on its hub");
});

// --- The tab ----------------------------------------------------------------------

test("the Targets tab sits between Activity and Users, for whoever sees Activity", () => {
	assert.match(app, /canActivity \? \["activity" as const, "targets" as const\] : \[\]/);
	const nav = app.slice(app.lastIndexOf('<nav className="dash-tabs"'), app.lastIndexOf("</nav>"));
	const tabs = [...nav.matchAll(/\{(\w+) \? <button[\s\S]*?setTab\("(\w+)"\)[\s\S]*?>\s*([A-Z][\w ]+?)\s*<\/button>/g)].map(([, gate, id, label]) => [gate, id, label]);
	assert.deepEqual(tabs.slice(0, 2), [["canActivity", "activity", "Activity"], ["canActivity", "targets", "Targets"]]);
	const ids = tabs.map(([, id]) => id);
	assert.ok(ids.indexOf("targets") < ids.indexOf("users"));
});

test("the tab polls the API only while it is open, and less often than Activity", () => {
	assert.match(app, /const targetsActive = tab === "targets" && canActivity;/);
	assert.match(app, /const TARGETS_POLL_MS = POLL_MS \* 4;/);
	assert.match(app, /useApi<TargetsResponse>\(targetsActive \? "\/api\/targets" : null, TARGETS_POLL_MS\)/);
	assert.match(app, /targetsActive && selectedTargetId \? `\/api\/targets\/\$\{encodeURIComponent\(selectedTargetId\)\}` : null,\s*TARGETS_POLL_MS,/);
	assert.match(app, /status=\{`live · refresh \$\{\(tab === "targets" \? TARGETS_POLL_MS : POLL_MS\) \/ 1000\}s`\}/);
});

test("the table has the KPIs, the filters, the columns, and cards with the same facts on phones", () => {
	for (const label of ["Targets", "Active", "Milestones done", "Est. cost"]) assert.ok(table.includes(`<Kpi label="${label}"`), label);
	assert.match(table, /const COLUMNS = \["Target", "User", "Status", "Milestones", "Current", "Workflows", "Est\. cost", "Last activity"\]/);
	assert.match(table, /TARGET_FILTERS\.map/);
	assert.match(table, /aria-pressed=\{filter === f\.id\}/);
	assert.match(table, /phone \? \(\s*<ul className="wf-cards" aria-label="Targets">/);
	const cards = table.slice(table.indexOf('<ul className="wf-cards"'), table.indexOf('<table className="wf-table">'));
	for (const label of ["Status", "User", "Milestones", "Current", "Workflows", "Est. cost", "Last activity"]) {
		assert.ok(cards.includes(`<dt>${label}</dt>`), `card label ${label}`);
	}
	assert.equal(table.match(/<MilestonesProgress /g).length, 2, "the segment bar, in the card and in the row");
	assert.equal(table.match(/shortId\(t\.instanceId\)/g).length, 2, "the instance, in the card and in the row");
});

test("the detail shows the read-only label, goal, KPIs, milestones, releases and log", () => {
	assert.match(detail, /Read only · edit in the hub/);
	for (const heading of ["Goal", "Done when", "Milestones", "Planner", "Releases", "Planner log"]) assert.ok(detail.includes(`<h3>${heading}</h3>`), heading);
	for (const label of ["Milestones done", "Workflows", "Releases"]) assert.ok(detail.includes(`<Kpi label="${label}"`), label);
	assert.match(detail, /label="Est\. cost"/);
	assert.match(detail, /<TargetStatusBadge status=\{target\.displayStatus\} \/>/);
	assert.match(detail, /planner\.agent/);
	assert.match(detail, /Open in Activity/);
	assert.match(app, /onOpenWorkflow=\{openInActivity\}/);
	assert.match(app, /Back to Targets/);
});

test("the detail keeps its Close button when the Target is gone, fails or is loading", () => {
	const early = detail.slice(detail.indexOf("if (missing || error || !target) {"), detail.indexOf("const { done, total } = milestoneProgress"));
	assert.match(early, /<DetailHead onClose=\{onClose\} \/>/);
	for (const text of ["This Target is no longer reported", "Target detail: ", "Loading Target..."]) assert.ok(early.includes(text), text);
	assert.match(detail, /<DetailHead onClose=\{onClose\}>\s*<span className="wf-title">\{target\.name\}<\/span>/);
	const head = detail.slice(detail.indexOf("function DetailHead"), detail.indexOf("function WorkflowLine"));
	assert.match(head, /onClick=\{onClose\}>\s*Close\s*<\/button>/);
});

test("there is no edit control: the tab only reads", () => {
	for (const [name, source] of [["TargetsTable", table], ["TargetDetail", detail], ["TargetLink", links]]) {
		assert.doesNotMatch(source, /<(input|select|textarea|form)\b/, name);
		assert.doesNotMatch(source, /\b(fetch|postJson|usePost)\b|method:/, name);
	}
	// The detail's only buttons: close it, and open a workflow in Activity.
	const buttons = [...detail.matchAll(/<button[\s\S]*?>\s*([A-Z][\w ]+?)\s*<\/button>/g)].map(([, label]) => label);
	assert.deepEqual(buttons, ["Close", "Open in Activity"]);
	assert.doesNotMatch(app, /client\.targets\.manage/);
});

// --- Links between Activity and Targets ---------------------------------------------

test("Activity's Target chip opens the Target without also opening the workflow", () => {
	assert.equal(workflows.match(/<TargetChip workflow=\{w\} onOpenTarget=\{onOpenTarget\} \/>/g).length, 2, "in the card and in the row");
	const chip = links.slice(links.indexOf("export function TargetChip"), links.indexOf("export function TargetCrumb"));
	assert.match(chip, /e\.stopPropagation\(\);\s*onOpenTarget\(targetId\);/);
	assert.match(chip, /`· \$\{milestone\}`/);
	assert.match(app, /const openTarget = \(id: string\) => \{\s*setTab\("targets"\);\s*selectTarget\(id\);/);
	assert.match(app, /onOpenTarget=\{openTarget\}\s*remoteWorkflows=/);
});

test("the workflow detail head names the Target and the milestone", () => {
	const head = workflowDetail.slice(workflowDetail.indexOf('className="wf-detail-head"'), workflowDetail.indexOf('className="wf-view-switch"'));
	assert.match(head, /<TargetCrumb workflow=\{w\} onOpenTarget=\{onOpenTarget \?\? null\} \/>/);
	assert.match(links, /` › \$\{milestoneNumber\(target\.position\)\}\$\{target\.title \? ` · \$\{target\.title\}` : ""\}`/);
});

test("opening a detail from another tab waits for the list above it before scrolling", () => {
	assert.match(app, /const listLoaded = tab === "targets" \? targets !== null : tab !== "activity" \|\| wfs !== null;/);
	assert.match(app, /if \(!scrollTarget \|\| !listLoaded\) return;/);
});

test("wide tables scroll inside their panel, and every milestone status has its colour", () => {
	for (const source of [table, workflows]) assert.match(source, /<div className="wf-table-scroll">\s*<table className="wf-table">/);
	assert.match(css, /\.wf-table-scroll \{ overflow-x: auto; \}/);
	for (const status of ["done", "running", "waiting", "failed", "ready"]) assert.match(css, new RegExp(`\\.target-status--${status} \\{ background: `));
});
