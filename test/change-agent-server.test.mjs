/**
 * The agent of a workflow when a hub changes it (contracts S1 to S4 of the change-agent program), tested
 * against the real server and its database: the list, the detail, the agent filter, the remote workflows,
 * the costs of each conversation, the estimates, the recovery's agent, and an event of a change that
 * arrives malformed. Events come in through /ingest, as a hub sends them, with their hub clock (created_at)
 * apart from their arrival, so a late batch can be tested.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { authed, login } from "./helpers.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "target-change-agent-"));
process.env.TARGET_SERVER_DB = path.join(tmpRoot, "t.db");
process.env.TARGET_DEVICE_LINKING_MODE = "optional";
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
const { hashToken } = await import("../auth.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
	server.close();
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// One login for the whole file: the server rate-limits logins.
const cookie = await login(base);

async function call(pathname, { method = "GET", headers = {}, body } = {}) {
	const res = await fetch(`${base}${pathname}`, {
		method,
		headers: { "content-type": "application/json", ...headers },
		body: body == null ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	let parsed = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = text;
	}
	return { status: res.status, body: parsed };
}
const operator = (pathname) => call(pathname, { headers: authed(cookie) });

// ---- Ingest helpers ----------------------------------------------------------

// The hub's clock: seconds from an hour ago. Arrival is the server's clock, so a batch sent later can carry an older created_at.
const T0 = Date.now() - 3_600_000;
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
const ev = (kind, workflowId, data, { t = 0, sessionId = null } = {}) => ({ id: randomUUID(), kind, workflow_id: workflowId, session_id: sessionId, created_at: at(t), data });

/** Sends one batch the way a hub does and asserts every event was accepted. Returns the events, to re-send them. */
async function ingest(events, { instanceId = "inst-change-agent" } = {}) {
	const res = await call("/ingest", {
		method: "POST",
		body: { batch_id: randomUUID(), instance_id: instanceId, version: "0.9.0", schema_version: 1, sent_at: at(0), user: { display_name: "QA" }, events },
	});
	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.deepEqual(res.body.rejected, []);
	return events;
}

/** Re-sends a batch as a hub does after a retry: the same events, a new batch id. */
async function resend(events) {
	return ingest(events);
}

// ---- Reads ---------------------------------------------------------------------

async function listed(query = "") {
	const res = await operator(`/api/workflows?limit=500${query ? `&${query}` : ""}`);
	assert.equal(res.status, 200);
	return res.body.workflows;
}
const rowOf = async (id, query = "") => (await listed(query)).find((w) => w.workflowId === id);
async function detailOf(id) {
	const res = await operator(`/api/workflows/${id}`);
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}

// ---- Pricing: one agent per rate, per million output tokens ------------------------

db.importPricingRules(
	[
		{ agent: "claude-code", model: "*", inputPerMtok: 1, outputPerMtok: 1 },
		{ agent: "codex", model: "*", inputPerMtok: 2, outputPerMtok: 2 },
	],
	"replace",
);

/** A usage snapshot of one conversation, which names the agent that ran it (as the hub sends it), `millions` of output tokens. */
const usage = (agent, millions, extra = {}) => ({ agent, input_tokens: 0, output_tokens: millions * 1_000_000, cache_read: 0, cache_creation: 0, model: "m-x", cost_usd: null, ...extra });

// ==== S1: the current agent =====================================================================

test("S1: a workflow that changed agent lists and details the new one, also after the old conversation's usage arrives late", async () => {
	const wf = "s1-switch";
	const first = await ingest([
		ev("workflow.created", wf, { name: "S1 switch", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", wf, usage("claude-code", 0.1), { t: 10, sessionId: "s1-claude" }),
		ev("workflow.updated", wf, { name: "S1 switch", agent: "codex" }, { t: 20 }),
	]);
	// A late usage of the claude conversation, a step of it, and the whole first batch again.
	await ingest([ev("usage.snapshot", wf, usage("claude-code", 0.2), { t: 15, sessionId: "s1-claude" }), ev("step.done", wf, { step_id: "s1-step", order_index: 0 }, { t: 16 })]);
	await resend(first);

	assert.equal((await rowOf(wf))?.agent, "codex", "the list says the new agent");
	assert.equal((await detailOf(wf)).workflow.agent, "codex", "the detail says the new agent");
	assert.ok(await rowOf(wf, "agent=claude-code"), "the claude filter still finds the workflow");
	assert.ok(await rowOf(wf, "agent=codex"), "the codex filter finds it too");
});

test("S1: the newest naming event is the hub's, not the last to arrive: an old batch delivered late does not bring the old agent back", async () => {
	const wf = "s1-late-retry";
	await ingest([ev("workflow.created", wf, { name: "S1 late", agent: "codex" }, { t: 0 }), ev("workflow.updated", wf, { name: "S1 late", agent: "codex" }, { t: 300 })]);
	// A batch with an earlier change to claude-code (created at t=200) that a hub retries only now.
	await ingest([ev("workflow.updated", wf, { name: "S1 late", agent: "claude-code" }, { t: 200 })]);
	assert.equal((await rowOf(wf))?.agent, "codex");
	assert.equal((await detailOf(wf)).workflow.agent, "codex");
});

test("S1: a workflow.plan that names an agent is a naming event too", async () => {
	const wf = "s1-plan";
	await ingest([ev("workflow.created", wf, { name: "S1 plan", agent: "claude-code" }, { t: 0 }), ev("workflow.plan", wf, { name: "S1 plan", status: "draft", steps: [], agent: "codex" }, { t: 10 })]);
	assert.equal((await rowOf(wf))?.agent, "codex");
});

test("S1: a workflow with no naming event shows the agent of its other events", async () => {
	const wf = "s1-fallback";
	await ingest([ev("usage.snapshot", wf, usage("gemini-cli", 0.1), { t: 5, sessionId: "s1-gem" }), ev("step.done", wf, { step_id: "s1-fb", order_index: 0 }, { t: 6 })]);
	assert.equal((await rowOf(wf))?.agent, "gemini-cli");
	assert.ok(await rowOf(wf, "agent=gemini-cli"), "the filter finds it by that agent");
});

test("S1: a standalone step's agent is never the workflow's agent, and the filter finds the workflow by it", async () => {
	const wf = "s1-standalone";
	await ingest([
		ev("workflow.created", wf, { name: "S1 standalone", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", wf, usage("codex", 0.1, { standalone: true, step_id: "s1-sa" }), { t: 50, sessionId: "s1-sa-session" }),
	]);
	assert.equal((await rowOf(wf))?.agent, "claude-code", "the list keeps the workflow's own agent");
	assert.equal((await detailOf(wf)).workflow.agent, "claude-code");
	assert.ok(await rowOf(wf, "agent=codex"), "the codex filter finds it: codex worked on the workflow through its standalone step");
	assert.ok(await rowOf(wf, "agent=claude-code"), "and the claude filter still finds it");
});

test("S1: a workflow whose only agent is a standalone step's has no agent, and the filter finds it by that agent", async () => {
	const wf = "s1-standalone-only";
	await ingest([ev("usage.snapshot", wf, usage("codex", 0.1, { standalone: true, step_id: "s1-only" }), { t: 5, sessionId: "s1-only-session" })]);
	assert.equal((await rowOf(wf))?.agent ?? null, null);
	assert.ok(await rowOf(wf, "agent=codex"), "the codex filter finds it");
});

test("S1: the filter finds a workflow by the runner of a standalone step whose usage was never reported", async () => {
	const wf = "s1-runner-only";
	await ingest([
		ev("workflow.created", wf, { name: "S1 runner", agent: "claude-code" }, { t: 0 }),
		ev("step.started", wf, { step_id: "s1-run", order_index: 0, standalone: true, runner: "gemini-cli", model: null, effort: null }, { t: 40 }),
		ev("step.failed", wf, { step_id: "s1-run", order_index: 0, standalone: true, runner: "gemini-cli" }, { t: 41 }),
	]);
	assert.equal((await rowOf(wf))?.agent, "claude-code");
	assert.ok(await rowOf(wf, "agent=gemini-cli"), "the gemini filter finds it: gemini-cli ran its standalone step");
});

test("S1: a step event that names the earlier agent, arriving later or in a repeated batch, does not change the agent", async () => {
	const wf = "s1-step-event";
	await ingest([ev("workflow.created", wf, { name: "S1 step", agent: "claude-code" }, { t: 0 }), ev("workflow.updated", wf, { name: "S1 step", agent: "codex" }, { t: 20 })]);
	// A batch that a hub sends after the change, with its step events of the claude conversation (hub times before the change).
	const late = await ingest([
		ev("step.started", wf, { step_id: "s1-se", order_index: 0, agent: "claude-code" }, { t: 15 }),
		ev("step.done", wf, { step_id: "s1-se", order_index: 0, agent: "claude-code" }, { t: 16 }),
	]);
	await resend(late);
	assert.equal((await rowOf(wf))?.agent, "codex", "the list says the new agent");
	assert.equal((await detailOf(wf)).workflow.agent, "codex", "the detail says the new agent");
	assert.ok(await rowOf(wf, "agent=claude-code"), "the claude filter finds it: its step events name claude");
	assert.ok(await rowOf(wf, "agent=codex"), "the codex filter finds it");
});

test("the agent filter reads its two workflow subqueries through their indexes, not a scan of events", () => {
	const sql = db.workflowsOfAgentSql();
	const plan = db
		.open()
		.prepare(`EXPLAIN QUERY PLAN ${sql}`)
		.all("probe-agent", "probe-agent")
		.map((r) => r.detail);
	assert.ok(plan.some((line) => line.includes("idx_events_agent")), `plan: ${plan.join(" | ")}`);
	assert.ok(plan.some((line) => line.includes("idx_events_standalone_runner")), `plan: ${plan.join(" | ")}`);
	assert.deepEqual(plan.filter((line) => /^SCAN events(?! USING)/.test(line)), []);
});

// ==== S2: remote workflows =========================================================================

test("S2: a remote workflow shows the agent its hub reports, also for a row that existed before the report; a workflow that reported nothing keeps its own", async () => {
	db.upsertClient({ id: "c-s2", name: "S2 client", tokenHash: hashToken("tok-s2"), status: "active" });
	const created = (localId, agent) => {
		const r = db.createRemoteWorkflow({ clientId: "c-s2", name: localId, agent, status: "pending" });
		if (localId) db.updateRemoteWorkflowLocalId({ remoteId: r.id, clientId: "c-s2", localId });
		return r;
	};
	const reported = created("wf-s2-reported", "claude-code");
	const silent = created("wf-s2-silent", "free-code");
	const unlinked = created(null, "gemini-cli");

	await ingest([ev("workflow.created", "wf-s2-reported", { name: "S2", agent: "codex" }, { t: 0 })]);

	const res = await operator("/api/sync/remote-workflows");
	assert.equal(res.status, 200);
	const byId = new Map(res.body.remote_workflows.map((w) => [w.id, w]));
	assert.equal(byId.get(reported.id)?.agent, "codex", "the hub's agent, on a row created before the report");
	assert.equal(byId.get(silent.id)?.agent, "free-code", "no report: the agent it was created with");
	assert.equal(byId.get(unlinked.id)?.agent, "gemini-cli", "no local workflow yet: the agent it was created with");

	const one = await operator(`/api/sync/remote-workflows/${reported.id}`);
	assert.equal(one.status, 200);
	assert.equal(one.body.remote_workflow.agent, "codex", "the single-row answer agrees with the list");
});

// ==== S3: costs and estimates =========================================================================

test("S3: each conversation is priced with the agent that ran it, before and after the change", async () => {
	const wf = "s3-switch";
	await ingest([
		ev("workflow.created", wf, { name: "S3 switch", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", wf, usage("claude-code", 1), { t: 10, sessionId: "s3-claude" }),
		ev("workflow.updated", wf, { name: "S3 switch", agent: "codex" }, { t: 20 }),
		ev("usage.snapshot", wf, usage("codex", 1), { t: 30, sessionId: "s3-codex" }),
	]);
	const row = await rowOf(wf);
	assert.equal(row.costUsd, 3, "$1 of claude plus $2 of codex");
	const detail = await detailOf(wf);
	const cost = Object.fromEntries(detail.usage.sessions.map((s) => [s.sessionId, s.costUsd]));
	assert.equal(cost["s3-claude"], 1);
	assert.equal(cost["s3-codex"], 2);
});

test("S3: the estimates leave out a workflow whose conversation two agents worked on, and keep the three other cases", async () => {
	const completed = (wf, t) => ev("workflow.status_changed", wf, { from: "running", to: "completed", manual: false }, { t });
	const single = "s3-est-single";
	const twoAgents = "s3-est-two-agents";
	const changedFirst = "s3-est-changed-first";
	const standaloneOther = "s3-est-standalone-other";
	await ingest([
		ev("workflow.created", single, { name: "single", agent: "codex" }, { t: 0 }),
		ev("usage.snapshot", single, usage("codex", 1), { t: 10, sessionId: "e-single" }),
		completed(single, 20),

		ev("workflow.created", twoAgents, { name: "two", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", twoAgents, usage("claude-code", 1), { t: 10, sessionId: "e-two-a" }),
		ev("workflow.updated", twoAgents, { name: "two", agent: "codex" }, { t: 20 }),
		ev("usage.snapshot", twoAgents, usage("codex", 1), { t: 30, sessionId: "e-two-b" }),
		completed(twoAgents, 40),

		ev("workflow.created", changedFirst, { name: "changed first", agent: "claude-code" }, { t: 0 }),
		ev("workflow.updated", changedFirst, { name: "changed first", agent: "codex" }, { t: 5 }),
		ev("usage.snapshot", changedFirst, usage("codex", 1), { t: 10, sessionId: "e-changed" }),
		completed(changedFirst, 20),

		ev("workflow.created", standaloneOther, { name: "standalone", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", standaloneOther, usage("claude-code", 1), { t: 10, sessionId: "e-sa-main" }),
		ev("usage.snapshot", standaloneOther, usage("codex", 1, { standalone: true, step_id: "e-sa" }), { t: 15, sessionId: "e-sa-step" }),
		completed(standaloneOther, 20),
	]);
	const history = new Map(db.estimateHistory().map((h) => [h.workflowId, h]));
	assert.equal(history.has(twoAgents), false, "two agents in the main conversation: left out");
	assert.equal(history.get(single)?.agent, "codex");
	assert.equal(history.get(single)?.totalCostUsd, 2);
	assert.equal(history.get(changedFirst)?.agent, "codex", "the agent changed before anything ran: it counts, with the agent that ran");
	assert.equal(history.get(changedFirst)?.totalCostUsd, 2);
	assert.equal(history.get(standaloneOther)?.agent, "claude-code", "a standalone step on another agent: it counts, for the conversation's agent");
	assert.equal(history.get(standaloneOther)?.totalCostUsd, 3, "the standalone step's cost is in the total, as before");
});

// ==== S4: the recovery's agent =========================================================================

test("S4: recoveryAgent is an id, null for the workflow's agent, or absent for a hub that never sent the key; the newest event that carries it wins", async () => {
	const setIt = "s4-set";
	const cleared = "s4-cleared";
	const absent = "s4-absent";
	const byPlan = "s4-plan";
	await ingest([
		ev("workflow.created", setIt, { name: "set", agent: "claude-code", recovery_agent: "codex", recovery_model: null, recovery_effort: null }, { t: 0 }),
		ev("workflow.created", cleared, { name: "cleared", agent: "claude-code", recovery_agent: "codex" }, { t: 0 }),
		ev("workflow.updated", cleared, { name: "cleared", agent: "claude-code", recovery_agent: null }, { t: 10 }),
		ev("workflow.created", absent, { name: "absent", agent: "claude-code" }, { t: 0 }),
		ev("workflow.created", byPlan, { name: "by plan", agent: "claude-code", recovery_agent: null }, { t: 0 }),
		ev("workflow.plan", byPlan, { name: "by plan", status: "draft", steps: [], recovery_agent: "codex" }, { t: 10 }),
	]);
	assert.equal((await rowOf(setIt))?.recoveryAgent, "codex");
	assert.equal((await detailOf(setIt)).workflow.recoveryAgent, "codex");
	assert.equal((await rowOf(cleared))?.recoveryAgent, null, "the newest event says null: the workflow's own agent");
	assert.equal((await detailOf(cleared)).workflow.recoveryAgent, null);
	assert.equal("recoveryAgent" in (await rowOf(absent)), false, "no event carried the key: absent in the list");
	assert.equal("recoveryAgent" in (await detailOf(absent)).workflow, false, "and absent in the detail");
	assert.equal((await rowOf(byPlan))?.recoveryAgent, "codex", "a plan that carries the key is the newest such event");
});

// ==== Events of a change that arrive malformed ============================================================

test("a workflow.agent_changed with a malformed payload is stored and breaks no answer", async () => {
	const wf = "s6-malformed";
	await ingest([
		ev("workflow.created", wf, { name: "malformed", agent: "claude-code" }, { t: 0 }),
		ev("workflow.agent_changed", wf, { from: 5, to: null, step_number: "x" }, { t: 10 }),
		ev("workflow.agent_changed", wf, {}, { t: 11 }),
		ev("workflow.agent_changed", wf, ["not", "an", "object"], { t: 12 }),
		ev("workflow.agent_changed", wf, null, { t: 13 }),
	]);
	assert.equal((await rowOf(wf))?.agent, "claude-code", "the agent of the created event stands");
	assert.equal((await detailOf(wf)).workflow.agent, "claude-code");
	const events = await operator("/api/events?kind=workflow.agent_changed&limit=100");
	assert.equal(events.status, 200);
	assert.ok(events.body.events.length >= 4, "the events are stored");
});

// ==== The agent queries use their indexes (no scan of the events table) ====================================

test("S1: an event dated ahead of its arrival does not hide a later change of agent or recovery agent", async () => {
	const wf = "s1-future-clock";
	// The created event's hub clock is four hours ahead of its arrival; the change arrives after it, dated later.
	await ingest([ev("workflow.created", wf, { name: "S1 future", agent: "claude-code", recovery_agent: "codex" }, { t: 18000 })]);
	await ingest([ev("workflow.updated", wf, { name: "S1 future", agent: "codex", recovery_agent: null }, { t: 4200 })]);
	assert.equal((await rowOf(wf))?.agent, "codex", "the list says the change that came after");
	assert.equal((await detailOf(wf)).workflow.agent, "codex", "and so does the detail");
	assert.equal((await rowOf(wf))?.recoveryAgent, null, "the recovery agent of the newer event (the workflow's own) wins too");
	assert.equal((await detailOf(wf)).workflow.recoveryAgent, null);
});

/** A usage snapshot from a hub from before it reported the agent: no agent of its own, `millions` of output tokens. */
const bareUsage = (millions) => ({ input_tokens: 0, output_tokens: millions * 1_000_000, cache_read: 0, cache_creation: 0, model: "m-x", cost_usd: null });

test("S3: a usage snapshot with no agent is priced with the agent that ran it when it was taken, not the workflow's current one", async () => {
	const wf = "s3-agentless";
	await ingest([
		ev("workflow.created", wf, { name: "S3 agentless", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", wf, bareUsage(1), { t: 10, sessionId: "s3-old-claude" }),
		ev("workflow.updated", wf, { name: "S3 agentless", agent: "codex" }, { t: 20 }),
	]);
	// The claude conversation's usage arrives late, after the change; the codex one comes last.
	await ingest([ev("usage.snapshot", wf, bareUsage(1), { t: 15, sessionId: "s3-late-claude" })]);
	await ingest([ev("usage.snapshot", wf, usage("codex", 1), { t: 30, sessionId: "s3-codex" })]);
	const detail = await detailOf(wf);
	const byId = Object.fromEntries(detail.usage.sessions.map((s) => [s.sessionId, s]));
	assert.equal(byId["s3-old-claude"].agent, "claude-code", "the session names the agent that ran it");
	assert.equal(byId["s3-old-claude"].costUsd, 1, "priced at the claude rate, $1 per million output tokens");
	assert.equal(byId["s3-late-claude"].agent, "claude-code");
	assert.equal(byId["s3-late-claude"].costUsd, 1);
	assert.equal(byId["s3-codex"].agent, "codex");
	assert.equal(byId["s3-codex"].costUsd, 2);
	assert.equal((await rowOf(wf))?.costUsd, 4, "the list adds the same three sessions");
});

test("S3: an estimate leaves out a workflow whose main conversation ran on two agents, one of them a hub from before", async () => {
	const completed = (wf, t) => ev("workflow.status_changed", wf, { from: "running", to: "completed", manual: false }, { t });
	const two = "s3-agentless-two";
	const one = "s3-agentless-one";
	await ingest([
		ev("workflow.created", two, { name: "two", agent: "claude-code" }, { t: 0 }),
		ev("usage.snapshot", two, bareUsage(1), { t: 10, sessionId: "s3-two-old" }),
		ev("workflow.updated", two, { name: "two", agent: "codex" }, { t: 20 }),
		ev("usage.snapshot", two, usage("codex", 1), { t: 30, sessionId: "s3-two-new" }),
		completed(two, 40),

		ev("workflow.created", one, { name: "one", agent: "codex" }, { t: 0 }),
		ev("usage.snapshot", one, bareUsage(1), { t: 10, sessionId: "s3-one" }),
		completed(one, 20),
	]);
	const estimates = new Map(db.estimateHistory().map((e) => [e.workflowId, e]));
	assert.equal(estimates.has(two), false, "two agents in its main conversation: left out, as S3 says");
	assert.equal(estimates.get(one)?.agent, "codex", "one agent, though its usage carries none: it counts");
	assert.equal(estimates.get(one)?.totalCostUsd, 2, "priced at the codex rate");
});

test("the agent reads use the partial naming indexes and the newest-first walk, not a scan of events", () => {
	const sql = db.workflowAgentSql(null);
	const plan = (text) =>
		db
			.open()
			.prepare(`EXPLAIN QUERY PLAN ${text}`)
			.all("wf-plan-probe", ...sql.params)
			.map((r) => r.detail);
	const agent = plan(sql.agent);
	assert.ok(agent.some((line) => line.includes("idx_events_agent_naming")), `agent plan: ${agent.join(" | ")}`);
	assert.deepEqual(agent.filter((line) => /^SCAN events(?! USING)/.test(line)), []);
	const recovery = plan(sql.recovery);
	assert.ok(recovery.some((line) => line.includes("idx_events_recovery_naming")), `recovery plan: ${recovery.join(" | ")}`);
	assert.deepEqual(recovery.filter((line) => /^SCAN events(?! USING)/.test(line)), []);
	const other = plan(sql.other);
	assert.ok(other.some((line) => line.includes("idx_events_workflow_received")), `fallback plan: ${other.join(" | ")}`);
	// The agent of a snapshot without one: the naming rows of its workflow taken at or before it.
	const taken = db
		.open()
		.prepare(`EXPLAIN QUERY PLAN SELECT ${sql.whenTaken} AS v FROM (SELECT ? AS workflow_id, ? AS data, ? AS takenAt) t`)
		.all(...sql.params, "wf-plan-probe", "{}", at(10))
		.map((r) => r.detail);
	assert.ok(taken.some((line) => line.includes("idx_events_agent_naming")), `taken plan: ${taken.join(" | ")}`);
	assert.deepEqual(taken.filter((line) => /^SCAN events(?! USING)/.test(line)), []);
});
