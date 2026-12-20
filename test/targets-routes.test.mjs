/**
 * GET /api/targets and GET /api/targets/:targetId (docs/targets.md): fed through
 * /ingest like a hub does, behind a session, in the same activity scope as the
 * workflows, answered by the dashboard reader through the response cache.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { once } from "node:events";
import { login } from "./helpers.mjs";
import { hashPassword } from "../auth.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-targets-routes-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "t.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";
process.env.TARGET_INGEST_TOKEN = "targets-ingest-token";

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
	server.close();
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

const PASSWORD = "targets-password-12";
const STAMP = "2026-12-17T10:00:00.000Z";
const cookies = {};
let sequence = 0;

const get = (pathname, cookie = cookies.admin, headers = {}) =>
	fetch(`${base}${pathname}`, { headers: { ...(cookie ? { cookie } : {}), ...headers } });
const body = async (pathname, cookie) => {
	const res = await get(pathname, cookie);
	assert.equal(res.status, 200, pathname);
	return res.json();
};

const event = (kind, data, workflowId = null, sessionId = null) => ({
	id: `route-${++sequence}`,
	kind,
	workflow_id: workflowId,
	session_id: sessionId,
	created_at: STAMP,
	data,
});

async function ingest(events) {
	const res = await fetch(`${base}/ingest`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer targets-ingest-token" },
		body: JSON.stringify({ instance_id: "inst-token", version: "0.2.0", user: { display_name: "Token hub" }, events }),
	});
	assert.equal(res.status, 200);
	const { accepted, rejected } = await res.json();
	assert.deepEqual([accepted.length, rejected], [events.length, []]);
}

const snapshot = (targetId, name, extra = {}) =>
	event("target.snapshot", {
		target_id: targetId,
		name,
		status: "active",
		planner_paused: false,
		goal: "Goal",
		done_criteria: "Done",
		planner_workflow_id: null,
		release_tag_pattern: "v0.N.0",
		milestones: [],
		updated_at: STAMP,
		...extra,
	});

const workflowEvents = (workflowId, name, cost) => [
	event("workflow.created", { name, agent: "claude" }, workflowId),
	event("workflow.plan", { name, status: "completed", steps: [{ step_id: `${workflowId}-1`, order_index: 0, kind: "task", status: "done" }] }, workflowId),
	event("usage.snapshot", { input_tokens: 1200, output_tokens: 80, context_window: 200000, cost_usd: cost }, workflowId, `session-${workflowId}`),
];

async function userWithRole(name, permissions) {
	const email = `${name}@example.com`;
	const role = db.createRole({ name: `role-${name}`, permissions });
	const user = db.createAuthUser({ email, roleId: role.id });
	db.setUserPassword(user.id, await hashPassword(PASSWORD));
	cookies[name] = await login(base, { email, password: PASSWORD });
	return user;
}

/** What a hub linked to `user` reports. */
function seedOwned(user, events) {
	const device = { id: `dev-${user.id}`, ownerUserId: user.id };
	db.upsertInstance({ instance_id: device.id, version: "0.2.0", user: null }, STAMP, device);
	for (const item of events) assert.equal(db.insertEvent(device.id, "0.2.0", item, STAMP, device), "inserted");
}

before(async () => {
	cookies.admin = await login(base);
	const ada = await userWithRole("ada", ["activity.read.own"]);
	const bob = await userWithRole("bob", ["activity.read.own"]);
	await userWithRole("viewer", ["activity.read"]);
	await userWithRole("nobody", ["client.read"]);

	seedOwned(ada, [...workflowEvents("wf-ada", "Ada's workflow", 3), snapshot("t-ada", "Ada's", { milestones: [{ milestone_id: "m1", position: 1, title: "One", status: "done", workflow_ids: ["wf-ada"] }] })]);
	seedOwned(bob, [snapshot("t-bob", "Bob's secret")]);
	await ingest([
		...workflowEvents("wf-1", "First", 1.5),
		...workflowEvents("wf-planner", "Planner", 0.5),
		snapshot("t-active", "Active", {
			planner_workflow_id: "wf-planner",
			milestones: [
				{ milestone_id: "m1", position: 1, title: "One", status: "done", created_by: "planner", skipped: false, workflow_ids: ["wf-1"], release: { version: "v0.1.0", tag: "v0.1.0", created_at: STAMP } },
				{ milestone_id: "m2", position: 2, title: "Two", status: "planned", created_by: "operator", skipped: false, workflow_ids: [], release: null },
			],
		}),
		snapshot("t-paused", "Paused", { planner_paused: true }),
		snapshot("t-achieved", "Achieved", { status: "achieved" }),
		event("target.log", { target_id: "t-active", milestone_id: "m1", kind: "release", message: "v0.1.0", created_at: "2026-12-17T09:00:00.000Z" }),
		event("target.log", { target_id: "t-active", milestone_id: null, kind: "decision", message: "Next: M2", created_at: "2026-12-17T09:30:00.000Z" }),
	]);
});

test("both routes answer 401 without a session and 403 without an activity permission", async () => {
	for (const route of ["/api/targets", "/api/targets?status=active", "/api/targets/t-active", "/api/targets/t-unknown"]) {
		const anonymous = await get(route, null);
		assert.equal(anonymous.status, 401, route);
		assert.deepEqual(await anonymous.json(), { error: "unauthorized" });
		const forbidden = await get(route, cookies.nobody);
		assert.equal(forbidden.status, 403, route);
		assert.deepEqual(await forbidden.json(), { error: "forbidden", permission: "activity.read.own" });
	}
});

test("GET /api/targets lists the Targets in the contract's shape", async () => {
	const { targets, ...rest } = await body("/api/targets");
	assert.deepEqual(rest, {});
	assert.deepEqual(targets.map((t) => t.targetId).sort(), ["t-achieved", "t-active", "t-ada", "t-bob", "t-paused"]);
	const { lastActivity, ...target } = targets.find((t) => t.targetId === "t-active");
	assert.ok(Number.isFinite(Date.parse(lastActivity)));
	assert.deepEqual(target, {
		targetId: "t-active",
		name: "Active",
		instanceId: "inst-token",
		user: "Token hub",
		status: "active",
		displayStatus: "active",
		plannerPaused: false,
		milestoneCount: 2,
		milestonesDone: 1,
		milestones: [
			{ position: 1, title: "One", status: "done" },
			{ position: 2, title: "Two", status: "planned" },
		],
		current: { position: 2, title: "Two" },
		workflowCount: 1,
		tokensIn: 2400,
		tokensOut: 160,
		estCost: 2,
	});
	assert.equal(targets.find((t) => t.targetId === "t-ada").user, "ada@example.com", "a linked hub shows its owner, as in Activity");
});

test("?status filters by display status, with paused derived from the planner", async () => {
	const ids = async (query) => (await body(`/api/targets${query}`)).targets.map((t) => t.targetId).sort();
	assert.deepEqual(await ids("?status=active"), ["t-active", "t-ada", "t-bob"]);
	assert.deepEqual(await ids("?status=paused"), ["t-paused"]);
	assert.deepEqual(await ids("?status=achieved"), ["t-achieved"]);
	assert.deepEqual(await ids("?status=draft"), []);
	assert.equal((await ids("?status=")).length, 5, "an empty status is no filter");
});

test("GET /api/targets/:targetId returns the detail, and its totals match /api/workflows", async () => {
	const { target, ...rest } = await body("/api/targets/t-active");
	assert.deepEqual(rest, {});
	const listed = (await body("/api/targets")).targets.find((t) => t.targetId === "t-active");
	for (const key of Object.keys(listed)) if (key !== "milestones") assert.deepEqual(target[key], listed[key], key);
	assert.deepEqual(
		Object.keys(target).filter((key) => !(key in listed)).sort(),
		["doneCriteria", "goal", "log", "planner", "plannerWorkflowId", "releaseTagPattern"],
	);
	// The planner is a workflow object too: it carries quotaWait (contract row S6), null without a wait.
	assert.deepEqual(target.planner, { workflowId: "wf-planner", name: "Planner", agent: "claude", status: "completed", quotaWait: null, estCost: 0.5 });
	assert.deepEqual(target.milestones[0], {
		milestoneId: "m1",
		position: 1,
		title: "One",
		status: "done",
		createdBy: "planner",
		release: { version: "v0.1.0", tag: "v0.1.0", createdAt: STAMP },
		workflows: [{ workflowId: "wf-1", name: "First", status: "completed", steps: { done: 1, total: 1 }, quotaWait: null, tokensIn: 1200, tokensOut: 80, estCost: 1.5 }],
	});
	assert.deepEqual(target.log.map((l) => [l.kind, l.milestoneId, l.message]), [["decision", null, "Next: M2"], ["release", "m1", "v0.1.0"]]);

	const rows = (await body("/api/workflows")).workflows.filter((w) => ["wf-1", "wf-planner"].includes(w.workflowId));
	assert.equal(rows.length, 2);
	assert.equal(target.tokensIn, rows[0].tokens.input + rows[1].tokens.input);
	assert.equal(target.tokensOut, rows[0].tokens.output + rows[1].tokens.output);
	assert.equal(target.estCost, rows[0].costUsd + rows[1].costUsd);
});

test("an unknown Target is 404 unknown_target", async () => {
	const res = await get("/api/targets/t-unknown");
	assert.equal(res.status, 404);
	assert.deepEqual(await res.json(), { error: "unknown_target" });
});

test("activity.read.own sees only the caller's Targets; activity.read sees all", async () => {
	const mine = await body("/api/targets", cookies.ada);
	assert.deepEqual(mine.targets.map((t) => [t.targetId, t.estCost]), [["t-ada", 3]]);
	assert.equal((await body("/api/targets/t-ada", cookies.ada)).target.milestones[0].workflows[0].name, "Ada's workflow");
	for (const foreign of ["t-bob", "t-active"]) {
		const res = await get(`/api/targets/${foreign}`, cookies.ada);
		assert.equal(res.status, 404, "a foreign Target is not told apart from one that does not exist");
		assert.deepEqual(await res.json(), { error: "unknown_target" });
	}
	assert.deepEqual((await body("/api/targets", cookies.bob)).targets.map((t) => t.targetId), ["t-bob"]);
	assert.equal((await body("/api/targets", cookies.viewer)).targets.length, 5);
});

test("the answers come from the reader thread through the cache, and new events refresh them", async () => {
	const first = await get("/api/targets?status=paused");
	assert.equal(first.headers.get("x-target-reader"), "worker");
	const etag = first.headers.get("etag");
	assert.equal((await get("/api/targets?status=paused", cookies.admin, { "if-none-match": etag })).status, 304);

	await ingest([snapshot("t-paused", "Resumed")]);
	assert.deepEqual((await body("/api/targets?status=paused")).targets, []);
	assert.equal((await body("/api/targets/t-paused")).target.name, "Resumed");

	await ingest([event("target.removed", { target_id: "t-paused" })]);
	assert.equal((await get("/api/targets/t-paused")).status, 404);
	assert.equal((await body("/api/targets")).targets.some((t) => t.targetId === "t-paused"), false);
	const log = await body("/api/events?kind=target.log");
	assert.equal(log.events.length, 2, "the log events stay");
});

test("GET /api/workflows and its detail carry the Target link the hub reported", async () => {
	await ingest([event("workflow.updated", { name: "First", target_id: "t-active", milestone_id: "m1" }, "wf-1")]);
	const link = { targetId: "t-active", milestoneId: "m1", target: { name: "Active", position: 1, title: "One" } };
	const { workflow } = await body("/api/workflows/wf-1");
	const row = (await body("/api/workflows")).workflows.find((w) => w.workflowId === "wf-1");
	for (const { targetId, milestoneId, target } of [workflow, row]) assert.deepEqual({ targetId, milestoneId, target }, link);
});

test("there are no write routes", async () => {
	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		for (const route of ["/api/targets", "/api/targets/t-active"]) {
			const res = await fetch(`${base}${route}`, { method, headers: { cookie: cookies.admin, "content-type": "application/json" }, body: "{}" });
			assert.equal(res.status, 405, `${method} ${route}`);
		}
	}
	assert.equal((await get("/api/targets/t-active")).status, 200);
});
