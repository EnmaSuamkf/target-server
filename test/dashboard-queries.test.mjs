/**
 * The dashboard read queries must keep returning exactly what they returned
 * before the query rewrite: stats, the workflow list (paged and filtered, with
 * and without an owner scope), the filter dropdown's names, workflow detail and
 * recent events.
 *
 * The goldens in test/fixtures/dashboard-queries/ were recorded from the
 * pre-rewrite implementation against test/dashboard-queries.fixture.mjs. They
 * are compared with deep equality, one test per case, so a regression names the
 * query that changed. Index and plan checks live further down this file.
 *
 * The agent cases (stats.agentCodex, stats.ownerAda, names.agentCodex) were re-recorded when the
 * agent filter began to find a workflow by the agent of its standalone steps (contract S1, change-agent
 * program): wf-01 api and wf-07 deploy ran standalone steps on codex, so codex now finds them.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "target-dashboard-queries-"));
process.env.TARGET_SERVER_DB = path.join(dir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(dir, "control.db");
process.env.TARGET_SECRETS_KEY = "ab".repeat(32);
delete process.env.TARGET_SECRETS_KEY_PREVIOUS;

const db = await import("../db.mjs");
const fixture = await import("./dashboard-queries.fixture.mjs");
const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "dashboard-queries");
const GROUPS = ["stats", "workflows", "names", "detail", "events"];

const golden = (group) => JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, `${group}.json`), "utf8"));

let actual;

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
	fixture.buildFixture(db);
	actual = fixture.runCases(db);
});

after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(dir, { recursive: true, force: true });
});

for (const group of GROUPS) {
	test(`${group}: the case list matches the goldens`, () => {
		assert.deepEqual(Object.keys(actual[group]).sort(), Object.keys(golden(group)).sort());
	});
	for (const label of Object.keys(golden(group))) {
		test(`${group}.${label} equals its golden`, () => {
			assert.deepEqual(actual[group][label], golden(group)[label]);
		});
	}
}

const INDEX_NAMES = ["idx_events_agent", "idx_events_sandbox", "idx_events_workflow_kind_received", "idx_events_workflow_received", "idx_events_target"];

const eventIndexes = () =>
	db
		.open()
		.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'")
		.all()
		.map((r) => r.name);

test("the dashboard indexes exist on the events table", () => {
	const present = eventIndexes();
	for (const name of INDEX_NAMES) assert.ok(present.includes(name), `missing index ${name}`);
});

for (const [facet, index] of [
	["agents", "idx_events_agent"],
	["sandboxes", "idx_events_sandbox"],
]) {
	for (const owner of [null, fixture.OWNER_ADA]) {
		test(`the ${facet} facet (${owner ? "owner scope" : "all owners"}) is answered from ${index}, not a table scan`, () => {
			const sql = db.statsFacetSql(owner);
			const detail = db
				.open()
				.prepare(`EXPLAIN QUERY PLAN ${sql[facet]}`)
				.all(...(facet === "agents" ? sql.agentParams : sql.params))
				.map((r) => r.detail);
			assert.ok(detail.some((line) => line.includes(index)), `plan does not use ${index}: ${detail.join(" | ")}`);
			const fullScans = detail.filter((line) => /^SCAN events(?! USING)/.test(line));
			assert.deepEqual(fullScans, [], `plan has a full scan of events: ${detail.join(" | ")}`);
		});
	}
}

test("re-opening the database keeps every index (later boots do not rebuild them)", () => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	db.open(process.env.TARGET_SERVER_DB);
	const present = eventIndexes();
	for (const name of INDEX_NAMES) assert.ok(present.includes(name), `missing index ${name} after re-open`);
});

test("agent, sandbox and image are read from any event kind that carries them, as before the rewrite", () => {
	const wf = "wf-any-kind";
	const stored = db.insertEvent(
		fixture.INSTANCE.ci,
		"0.9.1",
		{
			id: "any-kind-step",
			kind: "step.added",
			workflow_id: wf,
			created_at: "2026-02-01T00:00:00.000Z",
			data: { step_id: "s1", order_index: 0, agent: "agent-on-step", sandbox: "host", image: "image-on-step" },
		},
		"2026-02-01T00:00:00.000Z",
		null,
	);
	assert.equal(stored, "inserted");
	const detail = db.workflowDetail(wf);
	assert.equal(detail.workflow.agent, "agent-on-step");
	assert.equal(detail.workflow.sandbox, "host");
	assert.equal(detail.workflow.image, "image-on-step");
});
