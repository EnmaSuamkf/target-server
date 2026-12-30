/**
 * The upgrade of the change-agent program (contract S6): a database that the code of main wrote opens with
 * this code, keeps its data, gets the two naming indexes on its first boot, and gives the same lists, details,
 * estimates, stats, remote workflows and agent filters that main gave. The fixture (test/fixtures/change-agent/
 * main-written.db) was written by main's db.mjs (commit 9f420ad) with a workflow named by each case of the
 * program: a change-free API workflow with a standalone step on another agent and a malformed change event, a
 * running one, a plan snapshot, one named only by its usage, and one from an older hub with no created_at.
 * main-answers.json holds the answers main gave for it (test/fixtures/change-agent/answers.mjs).
 * The committed copy has its auth rows (the default admin the boot seeds) removed, so it carries no password
 * hash; the copy this test boots seeds them again, as any new database does.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { authed, login } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "change-agent", "main-written.db");
const GOLDEN = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "change-agent", "main-answers.json"), "utf8"));

// A copy of the fixture, so the boot below changes only the copy.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "target-change-agent-upgrade-"));
const dbPath = path.join(tmpRoot, "main-written", "t.db");
fs.mkdirSync(path.dirname(dbPath));
fs.copyFileSync(FIXTURE, dbPath);

process.env.TARGET_SERVER_DB = dbPath;
process.env.TARGET_DEVICE_LINKING_MODE = "optional";
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
const { answersOf, withoutSessionAgents } = await import("./fixtures/change-agent/answers.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
	server.close();
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("the database main wrote opens: its data is kept and the naming indexes are added on this boot", () => {
	const count = db.open().prepare("SELECT COUNT(*) AS n FROM events").get().n;
	assert.equal(count, GOLDEN.events, "every event main stored is still there");
	const indexes = db
		.open()
		.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'")
		.all()
		.map((r) => r.name);
	assert.ok(indexes.includes("idx_events_agent_naming"), "the agent naming index exists");
	assert.ok(indexes.includes("idx_events_recovery_naming"), "the recovery naming index exists");
});

test("the answers are main's: lists, details, estimates, stats and remote workflows", () => {
	const { agentFilters: _now, ...answers } = withoutSessionAgents(answersOf(db));
	const { agentFilters: _then, ...mainAnswers } = GOLDEN.answers;
	assert.deepEqual(answers, mainAnswers);
});

test("the agent filters are main's, plus the workflow that codex worked on through a standalone step (contract S1)", () => {
	const { agentFilters } = answersOf(db);
	const expected = { ...GOLDEN.answers.agentFilters, codex: [...GOLDEN.answers.agentFilters.codex, "fx-api"].sort() };
	assert.deepEqual(agentFilters, expected);
});

test("over HTTP the list answers main's workflows and agents", async () => {
	const cookie = await login(base);
	const res = await fetch(`${base}/api/workflows?limit=1000`, { headers: authed(cookie) });
	assert.equal(res.status, 200);
	const body = await res.json();
	const got = body.workflows.map((w) => [w.workflowId, w.agent]);
	const want = GOLDEN.answers.workflows.map((w) => [w.workflowId, w.agent]);
	assert.deepEqual(got, want);
});
