/**
 * Failure recovery (the Target hub's docs/failure-recovery.md) on the server:
 * the per-step toggle, its budget and its use (`recover_on_failure`,
 * `max_recoveries`, `recovery_count`), the workflow's `recovery_model`, the
 * `recovering` status and the `step.recovery` events, through ingest, the
 * dashboard API, remote workflows (commands and snapshots) and server templates
 * (create, edit, export, import, apply). A hub that predates the feature sends
 * none of it, and reads the step defaults: off, a budget of one, none used.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { authed, login } from "./helpers.mjs";

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "target-failure-recovery-")), "t.db");
process.env.TARGET_SERVER_DB = tmpDb;
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server, templateStepToAddPayload } = await import("../server.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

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

const operator = (pathname, opts = {}) => call(pathname, { ...opts, headers: authed(cookie) });

// ---- Ingest -----------------------------------------------------------------

const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

function ingest(instanceId, events) {
	return call("/ingest", {
		method: "POST",
		body: {
			batch_id: randomUUID(),
			instance_id: instanceId,
			version: "0.9.0",
			schema_version: 1,
			sent_at: at(),
			user: { display_name: "QA" },
			events,
		},
	});
}

const ev = (kind, workflowId, data, offsetMs = 0) => ({ id: randomUUID(), kind, workflow_id: workflowId, created_at: at(offsetMs), data });

async function listed(workflowId) {
	const res = await operator("/api/workflows?limit=200");
	assert.equal(res.status, 200);
	return res.body.workflows.find((w) => w.workflowId === workflowId);
}

async function detail(workflowId) {
	const res = await operator(`/api/workflows/${workflowId}`);
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}

test("ingest: a plan snapshot's recovery fields reach the list, the detail and each step", async () => {
	const wf = "wf-fr-plan";
	const res = await ingest("inst-fr-new", [
		ev("workflow.created", wf, { name: "fr plan", agent: "claude", recovery_model: "sonnet" }),
		ev("workflow.plan", wf, {
			name: "fr plan",
			status: "running",
			status_manual: false,
			recovery_model: "sonnet",
			steps: [
				{ step_id: "a", kind: "task", order_index: 0, description: "with recovery", status: "running", recover_on_failure: true, max_recoveries: 2, recovery_count: 0 },
				{ step_id: "b", kind: "task", order_index: 1, description: "without", status: "pending", recover_on_failure: false, max_recoveries: 1, recovery_count: 0 },
			],
		}),
	]);
	assert.equal(res.status, 200);
	assert.equal(res.body.rejected.length, 0);

	const row = await listed(wf);
	assert.equal(row.recoveryModel, "sonnet");
	const body = await detail(wf);
	assert.equal(body.workflow.recoveryModel, "sonnet");
	assert.deepEqual(
		body.steps.map((s) => [s.stepId, s.recoverOnFailure, s.maxRecoveries, s.recoveryCount]),
		[
			["a", true, 2, 0],
			["b", false, 1, 0],
		],
	);
});

test("ingest: a batch from an older hub, with no recovery fields, reads the defaults", async () => {
	const withPlan = "wf-fr-old-plan";
	const noPlan = "wf-fr-old-fold";
	await ingest("inst-fr-old", [
		ev("workflow.created", withPlan, { name: "old plan" }),
		ev("workflow.plan", withPlan, {
			name: "old plan",
			status: "draft",
			steps: [{ step_id: "x", kind: "task", order_index: 0, description: "old step", status: "pending", max_retries: 2, retry_count: 0 }],
		}),
		ev("workflow.created", noPlan, { name: "old fold" }),
		ev("step.added", noPlan, { step_id: "y", order_index: 0, description: "folded", manual_review: false, has_acceptance_criteria: false }),
	]);
	for (const wf of [withPlan, noPlan]) {
		const body = await detail(wf);
		assert.equal(body.workflow.recoveryModel, null, wf);
		assert.equal((await listed(wf)).recoveryModel, null, wf);
		assert.equal(body.steps.length, 1, wf);
		const [step] = body.steps;
		assert.equal(step.recoverOnFailure, false, wf);
		assert.equal(step.maxRecoveries, 1, wf);
		assert.equal(step.recoveryCount, 0, wf);
	}
	// The fields an older hub does send are untouched.
	assert.equal((await detail(withPlan)).steps[0].maxRetries, 2);
});

test("ingest: recovery_model without a plan comes from the latest workflow.created / workflow.updated", async () => {
	const wf = "wf-fr-model";
	await ingest("inst-fr-new", [ev("workflow.created", wf, { name: "model", recovery_model: "sonnet" }, -2000)]);
	assert.equal((await detail(wf)).workflow.recoveryModel, "sonnet");
	await ingest("inst-fr-new", [ev("workflow.updated", wf, { name: "model", recovery_model: "opus" }, -1000)]);
	assert.equal((await listed(wf)).recoveryModel, "opus");
	// An update that clears it (null) wins over the older value; one that omits the key does not.
	await ingest("inst-fr-new", [ev("workflow.updated", wf, { name: "model", recovery_model: null })]);
	assert.equal((await detail(wf)).workflow.recoveryModel, null);
	await ingest("inst-fr-new", [ev("workflow.updated", wf, { name: "renamed" }, 1000)]);
	assert.equal((await detail(wf)).workflow.recoveryModel, null);
});

test("ingest: the status `recovering` is accepted and returned by the list and the detail", async () => {
	// Straight from the event stream, with no plan snapshot.
	const wf = "wf-fr-recovering";
	const res = await ingest("inst-fr-status", [
		ev("workflow.created", wf, { name: "recovering wf" }, -3000),
		ev("step.started", wf, { step_id: "s", order_index: 0 }, -2000),
		ev("step.failed", wf, { step_id: "s", order_index: 0, error: { kind: "judge_rejected" } }, -1000),
		ev("workflow.status_changed", wf, { from: "running", to: "recovering", manual: false }),
	]);
	assert.equal(res.status, 200);
	assert.equal(res.body.rejected.length, 0);
	assert.equal((await listed(wf)).status, "recovering");
	assert.equal((await detail(wf)).workflow.status, "recovering");

	// From a plan snapshot.
	const planned = "wf-fr-recovering-plan";
	await ingest("inst-fr-status", [
		ev("workflow.plan", planned, {
			name: "recovering plan",
			status: "recovering",
			recovery_model: null,
			steps: [{ step_id: "p", kind: "task", order_index: 0, description: "p", status: "failed", recover_on_failure: true, max_recoveries: 1, recovery_count: 1 }],
		}),
	]);
	assert.equal((await listed(planned)).status, "recovering");
	const body = await detail(planned);
	assert.equal(body.workflow.status, "recovering");
	assert.equal(body.steps[0].recoveryCount, 1);
});

test("ingest: step.recovery events are stored whole and fold into the step", async () => {
	const wf = "wf-fr-events";
	const started = ev(
		"step.recovery",
		wf,
		{ step_id: "s", order_index: 0, action: "started", reason: "the judge rejected it", changes: "", recovery_id: "r1", failure_kind: "judge_rejected", recovery_count: 1, max_recoveries: 2 },
		-2000,
	);
	const relaunched = ev(
		"step.recovery",
		wf,
		{
			step_id: "s",
			order_index: 0,
			action: "relaunched",
			reason: "the judge rejected it",
			changes: "acceptance_criteria: goodbye → hello",
			summary: "The criteria contradicted the task.",
			recovery_id: "r1",
			failure_kind: "judge_rejected",
			recovery_count: 1,
			max_recoveries: 2,
		},
		-1000,
	);
	const gaveUp = ev("step.recovery", wf, { step_id: "s", order_index: 0, action: "gave_up", reason: "the budget is spent", changes: "", recovery_count: 2, max_recoveries: 2 });
	const res = await ingest("inst-fr-events", [
		ev("workflow.created", wf, { name: "events wf" }, -4000),
		ev("step.added", wf, { step_id: "s", order_index: 0, description: "task", manual_review: false, has_acceptance_criteria: true }, -3000),
		started,
		relaunched,
		gaveUp,
	]);
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.accepted.length, 5);

	const body = await detail(wf);
	const recoveries = body.events.filter((e) => e.kind === "step.recovery");
	assert.deepEqual(
		recoveries.map((e) => e.data.action).sort(),
		["gave_up", "relaunched", "started"],
	);
	const relaunchedRow = recoveries.find((e) => e.data.action === "relaunched");
	assert.equal(relaunchedRow.data.reason, "the judge rejected it");
	assert.equal(relaunchedRow.data.changes, "acceptance_criteria: goodbye → hello");
	assert.equal(relaunchedRow.data.summary, "The criteria contradicted the task.");
	assert.equal(recoveries.find((e) => e.data.action === "started").data.changes, "");

	// With no plan snapshot, the events say the step recovers, its budget and its use.
	const [step] = body.steps;
	assert.equal(step.recoverOnFailure, true);
	assert.equal(step.maxRecoveries, 2);
	assert.equal(step.recoveryCount, 2);

	const filtered = await operator(`/api/events?kind=step.recovery&workflow=${wf}`);
	assert.equal(filtered.status, 200);
	assert.equal(filtered.body.events.length, 3);
});

// The hub writes its "Recovery: …" notes without reporting them as step.note.*
// events; the same lines ride in the events' `changes`, joined by "; ".
const HUB_CHANGES =
	'step 1 description: "Write hello" → "Write hello and nothing else"; step 1 acceptanceCriteria: "out.txt contains goodbye" → "out.txt contains hello"; step 2 maxRetries: 0 → 1; step 1 status: failed → pending; retryCount: 0 → 0';

test("splitRecoveryChanges splits on each \"step N\" line and keeps a line's own semicolons", async () => {
	const { splitRecoveryChanges } = await import("../db.mjs");
	assert.deepEqual(splitRecoveryChanges(HUB_CHANGES), [
		'step 1 description: "Write hello" → "Write hello and nothing else"',
		'step 1 acceptanceCriteria: "out.txt contains goodbye" → "out.txt contains hello"',
		"step 2 maxRetries: 0 → 1",
		"step 1 status: failed → pending; retryCount: 0 → 0",
	]);
	assert.deepEqual(splitRecoveryChanges(""), []);
	assert.deepEqual(splitRecoveryChanges(undefined), []);
});

test("ingest: step.recovery events show the recovery trace as the step's notes, in order", async () => {
	const wf = "wf-fr-trace";
	const res = await ingest("inst-fr-trace", [
		ev("workflow.created", wf, { name: "trace wf" }, -5000),
		ev("step.added", wf, { step_id: "t1", order_index: 0, description: "task", manual_review: false, has_acceptance_criteria: true }, -4000),
		ev("step.added", wf, { step_id: "t2", order_index: 1, description: "other", manual_review: false, has_acceptance_criteria: false }, -3900),
		ev("step.recovery", wf, { step_id: "t1", order_index: 0, action: "started", reason: "judge rejected", changes: "", recovery_count: 1, max_recoveries: 1 }, -3000),
		ev(
			"step.recovery",
			wf,
			{ step_id: "t1", order_index: 0, action: "relaunched", reason: "judge rejected", changes: HUB_CHANGES, summary: "Aligned the criterion.", recovery_count: 1, max_recoveries: 1 },
			-2000,
		),
		ev("step.recovery", wf, { step_id: "t2", order_index: 1, action: "gave_up", reason: "nothing to change", changes: "", recovery_count: 1, max_recoveries: 1 }, -1000),
	]);
	assert.equal(res.status, 200);

	const body = await detail(wf);
	const t1 = body.steps.find((s) => s.stepId === "t1");
	assert.deepEqual(
		t1.notes.map((n) => [n.theme, n.source, n.content]),
		[
			[
				"neutral",
				"agent",
				[
					'Recovery: description: "Write hello" → "Write hello and nothing else"',
					'Recovery: acceptanceCriteria: "out.txt contains goodbye" → "out.txt contains hello"',
					"Recovery: step 2 maxRetries: 0 → 1",
					"Recovery: status: failed → pending; retryCount: 0 → 0",
					"Reason: judge rejected",
				].join("\n"),
			],
			["success", "agent", "Recovery relaunched the workflow: Aligned the criterion."],
		],
	);
	const t2 = body.steps.find((s) => s.stepId === "t2");
	assert.deepEqual(
		t2.notes.map((n) => [n.theme, n.content]),
		[["warning", "Recovery gave up: nothing to change"]],
	);
});

test("ingest: a hub that reports its own Recovery notes is not shown a second, derived copy", async () => {
	const wf = "wf-fr-trace-reported";
	await ingest("inst-fr-trace-reported", [
		ev("workflow.created", wf, { name: "reported wf" }, -5000),
		ev("step.added", wf, { step_id: "r1", order_index: 0, description: "task", manual_review: false, has_acceptance_criteria: true }, -4000),
		ev("step.note.added", wf, { step_id: "r1", note_id: "n-op", theme: "neutral", content: "operator note", source: "operator" }, -3500),
		ev("step.note.added", wf, { step_id: "r1", note_id: "n1", theme: "neutral", content: "Recovery: acceptanceCriteria: a → b\nReason: x", source: "agent" }, -3000),
		ev("step.recovery", wf, { step_id: "r1", order_index: 0, action: "relaunched", reason: "x", changes: "step 1 acceptanceCriteria: a → b", recovery_count: 1, max_recoveries: 1 }, -2000),
	]);
	const body = await detail(wf);
	const [step] = body.steps;
	assert.deepEqual(
		step.notes.map((n) => n.content),
		["operator note", "Recovery: acceptanceCriteria: a → b\nReason: x"],
	);
});

// ---- Remote workflows ---------------------------------------------------------

async function registerHub(name) {
	const reg = await call("/api/sync/register", {
		method: "POST",
		body: {
			name,
			capabilities: {
				commands: ["workflow.create", "workflow.set_context", "step.add", "step.edit", "workflow.create_with_steps", "workflow.set_schedule"],
				runners: [{ id: "claude", installed: true }],
			},
		},
	});
	assert.equal(reg.status, 201);
	return { id: reg.body.client_id, headers: { authorization: `Bearer ${reg.body.client_token}` } };
}

const hub = await registerHub("Recovery hub");

async function pendingCommands(remoteId) {
	const res = await operator(`/api/sync/remote-workflows/${remoteId}`);
	assert.equal(res.status, 200);
	return res.body;
}

const enqueue = (remoteId, type, payload) =>
	operator(`/api/sync/remote-workflows/${remoteId}/commands`, { method: "POST", body: { type, payload } });

test("remote create: per-step fields ride on each step.add; workflow.create carries only recovery_model", async () => {
	const res = await operator("/api/sync/remote-workflows", {
		method: "POST",
		body: {
			client_id: hub.id,
			name: "QA-fr create",
			recovery_model: "sonnet",
			steps: [
				{ description: "Recovers", acceptance_criteria: "Done", recover_on_failure: true, max_recoveries: 2 },
				{ description: "Plain" },
			],
		},
	});
	assert.equal(res.status, 201, JSON.stringify(res.body));
	assert.equal(res.body.command.type, "workflow.create");
	assert.deepEqual(res.body.command.payload, { name: "QA-fr create", sandbox: "docker", recovery_model: "sonnet" });
	assert.equal(res.body.remote_workflow.recovery_model, "sonnet");
	assert.equal(res.body.step_commands.length, 2);
	const [first, second] = res.body.step_commands;
	assert.equal(first.type, "step.add");
	assert.equal(first.payload.recover_on_failure, true);
	assert.equal(first.payload.max_recoveries, 2);
	assert.equal(first.payload.acceptance_criteria, "Done");
	// Not given: not sent, so the hub applies its own step defaults.
	assert.ok(!("recover_on_failure" in second.payload));
	assert.ok(!("max_recoveries" in second.payload));

	const body = await pendingCommands(res.body.remote_workflow.id);
	assert.deepEqual(
		body.steps.map((s) => [s.step_key, s.recover_on_failure, s.max_recoveries]),
		[
			["step-1", true, 2],
			["step-2", false, 1],
		],
	);
	assert.deepEqual(
		body.pending_commands.map((c) => c.type),
		["workflow.create", "step.add", "step.add"],
	);
});

test("remote create: no recovery_model given means none is sent", async () => {
	const res = await operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-fr no model" } });
	assert.equal(res.status, 201);
	assert.ok(!("recovery_model" in res.body.command.payload));
	assert.equal(res.body.remote_workflow.recovery_model, null);
	assert.deepEqual(res.body.step_commands, []);
});

test("remote create: invalid recovery fields are a 400 and create nothing", async () => {
	const before = (await operator("/api/sync/remote-workflows")).body.remote_workflows.length;
	for (const step of [
		{ description: "x", recover_on_failure: "yes" },
		{ description: "x", recover_on_failure: "true" },
		{ description: "x", max_recoveries: -1 },
		{ description: "x", max_recoveries: 1.5 },
		{ description: "x", max_recoveries: "2" },
	]) {
		const res = await operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-fr bad", steps: [step] } });
		assert.equal(res.status, 400, JSON.stringify(step));
	}
	const badModel = await operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-fr bad", recovery_model: 7 } });
	assert.equal(badModel.status, 400);
	assert.equal((await operator("/api/sync/remote-workflows")).body.remote_workflows.length, before);
});

test("remote steps: step.add and step.edit carry the fields; an edit that omits them keeps the stored values", async () => {
	const created = await operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-fr edit" } });
	const remoteId = created.body.remote_workflow.id;

	const add = await enqueue(remoteId, "step.add", { step_key: "s1", description: "First", recover_on_failure: true, max_recoveries: 2 });
	assert.equal(add.status, 201, JSON.stringify(add.body));
	assert.equal(add.body.command.payload.recover_on_failure, true);
	assert.equal(add.body.command.payload.max_recoveries, 2);
	const addPlain = await enqueue(remoteId, "step.add", { step_key: "s2", description: "Second" });
	assert.equal(addPlain.status, 201);
	assert.ok(!("recover_on_failure" in addPlain.body.command.payload));

	// The edit without them: not in the command, kept in the mirrored plan.
	const edit = await enqueue(remoteId, "step.edit", { step_key: "s1", description: "First, edited" });
	assert.equal(edit.status, 201, JSON.stringify(edit.body));
	assert.deepEqual(edit.body.command.payload, { step_key: "s1", description: "First, edited" });
	let steps = (await pendingCommands(remoteId)).steps;
	assert.deepEqual(
		steps.map((s) => [s.step_key, s.description, s.recover_on_failure, s.max_recoveries]),
		[
			["s1", "First, edited", true, 2],
			["s2", "Second", false, 1],
		],
	);

	// The edit with them: sent and mirrored.
	const turnOn = await enqueue(remoteId, "step.edit", { step_key: "s2", recover_on_failure: true, max_recoveries: 0 });
	assert.equal(turnOn.status, 201, JSON.stringify(turnOn.body));
	assert.deepEqual(turnOn.body.command.payload, { step_key: "s2", recover_on_failure: true, max_recoveries: 0 });
	const turnOff = await enqueue(remoteId, "step.edit", { step_key: "s1", recover_on_failure: false });
	assert.equal(turnOff.status, 201);
	steps = (await pendingCommands(remoteId)).steps;
	assert.deepEqual(
		steps.map((s) => [s.step_key, s.recover_on_failure, s.max_recoveries]),
		[
			["s1", false, 2],
			["s2", true, 0],
		],
	);
});

test("remote steps: invalid recovery fields on step.add / step.edit / create_with_steps are a 400", async () => {
	const created = await operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-fr invalid" } });
	const remoteId = created.body.remote_workflow.id;
	const cases = [
		["step.add", { step_key: "s1", description: "x", recover_on_failure: "yes" }],
		["step.add", { step_key: "s1", description: "x", max_recoveries: -1 }],
		["step.add", { step_key: "s1", description: "x", max_recoveries: 2.5 }],
		["step.edit", { step_key: "s1", recover_on_failure: 1 }],
		["step.edit", { step_key: "s1", max_recoveries: "3" }],
		["workflow.create_with_steps", { name: "n", steps: [{ step_key: "a", description: "x", max_recoveries: -2 }] }],
	];
	for (const [type, payload] of cases) {
		const res = await enqueue(remoteId, type, payload);
		assert.equal(res.status, 400, `${type} ${JSON.stringify(payload)}`);
	}
	assert.deepEqual((await pendingCommands(remoteId)).steps, [], "nothing was mirrored");

	const ok = await enqueue(remoteId, "workflow.create_with_steps", {
		name: "with steps",
		steps: [{ step_key: "a", description: "x", recover_on_failure: true, max_recoveries: 3 }],
	});
	assert.equal(ok.status, 201, JSON.stringify(ok.body));
	assert.equal(ok.body.command.payload.steps[0].recover_on_failure, true);
	assert.equal(ok.body.command.payload.steps[0].max_recoveries, 3);
});

test("remote snapshot: a hub-cloned instance stores each step's fields (defaults when the hub sends none)", async () => {
	const series = await operator("/api/sync/remote-workflows", {
		method: "POST",
		body: { client_id: hub.id, name: "QA-fr series", agent: "claude", schedule: { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid" } },
	});
	assert.equal(series.status, 201, JSON.stringify(series.body));
	const remoteId = randomUUID();
	const res = await call("/api/sync/events", {
		method: "POST",
		headers: hub.headers,
		body: {
			events: [
				{
					id: `instance-created:${remoteId}`,
					type: "schedule.instance_created",
					remote_id: remoteId,
					payload: {
						series_id: series.body.series.id,
						previous_remote_id: series.body.remote_workflow.id,
						name: "QA-fr series · 1",
						scheduled_for: "2026-12-01T08:00:00.000Z",
						schedule: { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid", include_previous: true },
						agent: "claude",
						sandbox: "docker",
						conversation_context: null,
						steps: [
							{ step_key: "s1", description: "Recovers", use_subagent: true, max_retries: 0, retry_interval_seconds: 0, recover_on_failure: true, max_recoveries: 2 },
							{ step_key: "s2", description: "Old shape", use_subagent: true, max_retries: 0, retry_interval_seconds: 0 },
						],
						tcp_selections: [],
						resource_selections: [],
					},
				},
			],
		},
	});
	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.deepEqual(res.body.rejected, []);
	const steps = (await pendingCommands(remoteId)).steps;
	assert.deepEqual(
		steps.map((s) => [s.step_key, s.recover_on_failure, s.max_recoveries]),
		[
			["s1", true, 2],
			["s2", false, 1],
		],
	);
});

// ---- Server templates -----------------------------------------------------------

async function createTemplate(body) {
	const res = await operator("/api/templates", { method: "POST", body });
	assert.equal(res.status, 201, JSON.stringify(res.body));
	return res.body.template;
}

test("templates: create and edit keep recoverOnFailure / maxRecoveries; a step without them gets the defaults", async () => {
	const template = await createTemplate({
		name: "QA-fr template",
		steps: [
			{ description: "Recovers", recoverOnFailure: true, maxRecoveries: 2 },
			{ description: "Plain" },
		],
	});
	assert.deepEqual(
		template.steps.map((s) => [s.recoverOnFailure, s.maxRecoveries]),
		[
			[true, 2],
			[false, 1],
		],
	);
	const edited = await operator(`/api/templates/${template.id}`, {
		method: "PATCH",
		body: { steps: [{ description: "Recovers", recoverOnFailure: false, maxRecoveries: 3 }, { description: "Plain", recoverOnFailure: true }] },
	});
	assert.equal(edited.status, 200, JSON.stringify(edited.body));
	assert.deepEqual(
		edited.body.template.steps.map((s) => [s.recoverOnFailure, s.maxRecoveries]),
		[
			[false, 3],
			[true, 1],
		],
	);
	const stored = await operator(`/api/templates/${template.id}`);
	assert.equal(stored.body.template.steps[1].recoverOnFailure, true);

	for (const bad of [{ recoverOnFailure: "yes" }, { maxRecoveries: -1 }, { maxRecoveries: 1.5 }]) {
		const res = await operator("/api/templates", { method: "POST", body: { name: "QA-fr bad", steps: [{ description: "x", ...bad }] } });
		assert.equal(res.status, 422, JSON.stringify(bad));
	}
});

test("templates: export carries the fields, import keeps them, an older bundle imports with the defaults", async () => {
	const template = await createTemplate({ name: "QA-fr bundle", steps: [{ description: "Recovers", recoverOnFailure: true, maxRecoveries: 2 }] });
	const exported = await operator(`/api/templates/${template.id}/export`);
	assert.equal(exported.status, 200);
	const [entry] = exported.body.templates;
	assert.equal(entry.steps[0].recoverOnFailure, true);
	assert.equal(entry.steps[0].maxRecoveries, 2);

	const imported = await operator("/api/templates/import", { method: "POST", body: { ...exported.body, templates: [{ ...entry, name: "QA-fr bundle copy" }] } });
	assert.equal(imported.status, 201, JSON.stringify(imported.body));
	const [copy] = imported.body.templates;
	assert.equal(copy.steps[0].recoverOnFailure, true);
	assert.equal(copy.steps[0].maxRecoveries, 2);

	// A bundle written before Failure recovery (version 1, no fields).
	const old = await operator("/api/templates/import", {
		method: "POST",
		body: {
			kind: "target.templates",
			schemaVersion: 1,
			templates: [{ name: "QA-fr old bundle", tags: [], steps: [{ description: "Old", acceptanceCriteria: null, manualReview: false, useSubagent: true, maxRetries: 1, retryIntervalSeconds: 0 }] }],
		},
	});
	assert.equal(old.status, 201, JSON.stringify(old.body));
	assert.equal(old.body.templates[0].steps[0].recoverOnFailure, false);
	assert.equal(old.body.templates[0].steps[0].maxRecoveries, 1);
	assert.equal(old.body.templates[0].steps[0].maxRetries, 1);
});

test("templates: applying one to a remote workflow sends the fields on each step.add", async () => {
	const template = await createTemplate({
		name: "QA-fr apply",
		steps: [
			{ description: "Recovers", recoverOnFailure: true, maxRecoveries: 2 },
			{ description: "Plain" },
		],
	});
	const created = await operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-fr from template", template_id: template.id } });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	assert.deepEqual(
		created.body.step_commands.map((c) => [c.type, c.payload.recover_on_failure, c.payload.max_recoveries]),
		[
			["step.add", true, 2],
			["step.add", false, 1],
		],
	);

	const appended = await operator(`/api/sync/remote-workflows/${created.body.remote_workflow.id}/steps/from-template`, {
		method: "POST",
		body: { template_id: template.id },
	});
	assert.equal(appended.status, 201, JSON.stringify(appended.body));
	assert.deepEqual(
		appended.body.commands.map((c) => [c.payload.step_key, c.payload.recover_on_failure, c.payload.max_recoveries]),
		[
			["step-3", true, 2],
			["step-4", false, 1],
		],
	);
	assert.deepEqual(
		appended.body.steps.map((s) => [s.step_key, s.recover_on_failure, s.max_recoveries]),
		[
			["step-1", true, 2],
			["step-2", false, 1],
			["step-3", true, 2],
			["step-4", false, 1],
		],
	);
});

test("templateStepToAddPayload maps recoverOnFailure / maxRecoveries for agent and command steps", () => {
	const agent = templateStepToAddPayload({ description: "a", recoverOnFailure: true, maxRecoveries: 3 }, "s1");
	assert.equal(agent.recover_on_failure, true);
	assert.equal(agent.max_recoveries, 3);
	const command = templateStepToAddPayload({ kind: "command", pipelineId: "p1", description: "run", recoverOnFailure: true, maxRecoveries: 0 }, "s2");
	assert.equal(command.recover_on_failure, true);
	assert.equal(command.max_recoveries, 0);
	// A template stored before Failure recovery: the step defaults.
	const old = templateStepToAddPayload({ description: "old" }, "s3");
	assert.equal(old.recover_on_failure, false);
	assert.equal(old.max_recoveries, 1);
});
