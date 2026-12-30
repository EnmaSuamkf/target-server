/**
 * Standalone steps (the Target hub's docs/standalone-steps.md) on the server: a
 * step of kind `standalone` runs outside its workflow's conversation, in a session
 * of its own, with four settings (agent, model, permission mode and sandbox) that
 * are a string, or null for "inherited from the workflow".
 *
 * One block per row of the contract with the hub: the plan (1), the remote step
 * commands (2), the `step_kinds` capability (3), templates (4) and usage (5); and
 * the steps of a scheduled run (`schedule.instance_created`).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { authed, DEFAULT_ADMIN_EMAIL, login } from "./helpers.mjs";

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "target-standalone-steps-")), "t.db");
process.env.TARGET_SERVER_DB = tmpDb;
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

/** The four settings under their names on the wire, in the plan, the commands and the events. */
const WIRE = ["standalone_runner", "standalone_model", "standalone_permission_mode", "standalone_sandbox"];
/** The same four in templates and in the dashboard API. */
const CAMEL = ["standaloneRunner", "standaloneModel", "standalonePermissionMode", "standaloneSandbox"];
const VALUES = ["claude", "sonnet", "readOnly", "docker"];
const INHERITED = [null, null, null, null];

const named = (names, values) => Object.fromEntries(names.map((name, i) => [name, values[i]]));
const wire = (values = VALUES) => named(WIRE, values);
const camel = (values = VALUES) => named(CAMEL, values);
const pick = (source, names) => Object.fromEntries(names.filter((name) => name in source).map((name) => [name, source[name]]));

function assertNoSettings(step, message) {
	assert.deepEqual(pick(step, [...WIRE, ...CAMEL]), {}, message);
}

// ---- Ingest helpers ----------------------------------------------------------

const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

async function ingest(instanceId, events) {
	const res = await call("/ingest", {
		method: "POST",
		body: { batch_id: randomUUID(), instance_id: instanceId, version: "0.9.0", schema_version: 1, sent_at: at(), user: { display_name: "QA" }, events },
	});
	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.deepEqual(res.body.rejected, []);
}

const ev = (kind, workflowId, data, { offsetMs = 0, sessionId } = {}) => ({
	id: randomUUID(),
	kind,
	workflow_id: workflowId,
	...(sessionId ? { session_id: sessionId } : {}),
	created_at: at(offsetMs),
	data,
});

async function workflow(workflowId) {
	const res = await operator(`/api/workflows/${workflowId}`);
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}

async function listedWorkflow(workflowId) {
	const res = await operator("/api/workflows?limit=200");
	assert.equal(res.status, 200);
	return res.body.workflows.find((w) => w.workflowId === workflowId);
}

// ---- Hub helpers -------------------------------------------------------------

const COMMANDS = [
	"workflow.create",
	"workflow.create_with_steps",
	"workflow.set_context",
	"workflow.set_schedule",
	"step.add",
	"step.edit",
	"template.upsert",
	"template.delete",
];
const RESOURCES = { version: 2, templates: true, tcp_tools: true, resource_sets: true };
const RUNNERS = [{ id: "claude", installed: true }];
const OLD_HUB = { commands: COMMANDS, resources: RESOURCES, runners: RUNNERS };
const NEW_HUB = { ...OLD_HUB, step_kinds: ["task", "command", "standalone"] };

async function registerHub(name, capabilities = NEW_HUB) {
	const reg = await call("/api/sync/register", { method: "POST", body: { name, capabilities } });
	assert.equal(reg.status, 201, JSON.stringify(reg.body));
	return { id: reg.body.client_id, headers: { authorization: `Bearer ${reg.body.client_token}` } };
}

async function heartbeat(hub, capabilities) {
	const res = await call("/api/sync/heartbeat", { method: "POST", headers: hub.headers, body: { status: "idle", ...(capabilities ? { capabilities } : {}) } });
	assert.equal(res.status, 200, JSON.stringify(res.body));
}

/** What the hub takes from its queue, which is what it is sent. */
async function poll(hub) {
	const res = await call("/api/sync/commands", { headers: hub.headers });
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body.commands;
}

const createRemote = (hub, body = {}) => operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-standalone", ...body } });

async function remoteWorkflow(hub, body) {
	const res = await createRemote(hub, body);
	assert.equal(res.status, 201, JSON.stringify(res.body));
	return res.body.remote_workflow.id;
}

async function remote(remoteId) {
	const res = await operator(`/api/sync/remote-workflows/${remoteId}`);
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}

const remoteStep = async (remoteId, stepKey) => (await remote(remoteId)).steps.find((s) => s.step_key === stepKey);
const remoteWorkflowCount = async () => (await operator("/api/sync/remote-workflows")).body.remote_workflows.length;

const enqueue = (remoteId, type, payload) => operator(`/api/sync/remote-workflows/${remoteId}/commands`, { method: "POST", body: { type, payload } });

async function sent(remoteId, type, payload) {
	const res = await enqueue(remoteId, type, payload);
	assert.equal(res.status, 201, JSON.stringify(res.body));
	return res.body.command.payload;
}

async function createTemplate(body) {
	const res = await operator("/api/templates", { method: "POST", body });
	assert.equal(res.status, 201, JSON.stringify(res.body));
	return res.body.template;
}

function assertStandaloneUnsupported(res, command, message) {
	assert.equal(res.status, 409, `${message ?? command}: ${JSON.stringify(res.body)}`);
	assert.deepEqual(res.body, {
		error: "capability_unsupported",
		detail: "Client does not support standalone steps",
		required: { step_kinds: ["standalone"], command },
	});
}

// ---- Row 1: the plan -----------------------------------------------------------

test("row 1: the plan and every step read keep kind standalone and its four settings, null for what is inherited", async () => {
	const wf = "wf-sa-plan";
	await ingest("inst-sa-new", [
		ev("workflow.created", wf, { name: "plan wf", agent: "claude" }, { offsetMs: -2000 }),
		ev(
			"workflow.plan",
			wf,
			{
				name: "plan wf",
				status: "draft",
				steps: [
					{ step_id: "a", kind: "task", order_index: 0, description: "agent", status: "pending", use_subagent: true },
					{ step_id: "b", kind: "standalone", order_index: 1, description: "own settings", status: "pending", use_subagent: false, ...wire() },
					{ step_id: "c", kind: "standalone", order_index: 2, description: "inherits", status: "pending", use_subagent: false, ...wire(INHERITED) },
					// The fields may also be missing: the same as null.
					{ step_id: "d", kind: "standalone", order_index: 3, description: "bare", status: "pending" },
				],
			},
			{ offsetMs: -1000 },
		),
	]);
	const { steps } = await workflow(wf);
	assert.deepEqual(steps.map((s) => [s.stepId, s.kind]), [["a", "task"], ["b", "standalone"], ["c", "standalone"], ["d", "standalone"]]);
	assertNoSettings(steps[0], "an agent step has none of the four");
	assert.deepEqual(pick(steps[1], CAMEL), camel());
	assert.deepEqual(pick(steps[2], CAMEL), camel(INHERITED));
	assert.deepEqual(pick(steps[3], CAMEL), camel(INHERITED));
	assert.deepEqual(steps.map((s) => s.useSubagent), [true, false, false, false], "a standalone step never has a subagent");
	assert.deepEqual(steps.map((s) => s.pipelineId), [null, null, null, null]);

	// The next plan is the whole truth: the kind and a setting can change.
	await ingest("inst-sa-new", [
		ev("workflow.plan", wf, {
			name: "plan wf",
			status: "draft",
			steps: [
				{ step_id: "a", kind: "standalone", order_index: 0, description: "agent", status: "pending", ...wire([null, "haiku", null, null]) },
				{ step_id: "b", kind: "task", order_index: 1, description: "own settings", status: "pending", use_subagent: true },
			],
		}),
	]);
	const changed = (await workflow(wf)).steps;
	assert.equal(changed[0].kind, "standalone");
	assert.deepEqual(pick(changed[0], CAMEL), camel([null, "haiku", null, null]));
	assert.equal(changed[1].kind, "task");
	assertNoSettings(changed[1]);
});

test("row 1: with no plan, the step's own events say it is standalone", async () => {
	const wf = "wf-sa-fold";
	await ingest("inst-sa-new", [
		ev("workflow.created", wf, { name: "fold wf" }, { offsetMs: -2000 }),
		ev("step.started", wf, { step_id: "x", order_index: 0, standalone: true }, { offsetMs: -1000 }),
		ev("step.started", wf, { step_id: "y", order_index: 1 }),
	]);
	const { steps } = await workflow(wf);
	assert.deepEqual(steps.map((s) => [s.stepId, s.kind, s.useSubagent]), [["x", "standalone", false], ["y", "task", true]]);
});

test("row 1: the plan of an older hub reads as before", async () => {
	const wf = "wf-sa-old";
	await ingest("inst-sa-old", [
		ev("workflow.created", wf, { name: "old wf" }, { offsetMs: -1000 }),
		ev("workflow.plan", wf, {
			name: "old wf",
			status: "draft",
			steps: [
				{ step_id: "ctx", kind: "context", order_index: 0, description: "context", status: "done" },
				{ step_id: "t", kind: "task", order_index: 1, description: "task", status: "pending", use_subagent: false },
				{ step_id: "c", kind: "command", order_index: 2, description: "run", status: "pending", pipeline_id: "p-1" },
				{ step_id: "n", order_index: 3, description: "no kind", status: "pending" },
			],
		}),
	]);
	const { steps } = await workflow(wf);
	assert.deepEqual(
		steps.map((s) => [s.stepId, s.kind, s.useSubagent, s.pipelineId]),
		[
			["ctx", "context", true, null],
			["t", "task", false, null],
			["c", "command", false, "p-1"],
			["n", "task", true, null],
		],
	);
	for (const step of steps) assertNoSettings(step, step.stepId);
});

// ---- Row 2: remote step commands -----------------------------------------------

const hub = await registerHub("Standalone hub");

test("row 2: step.add sends kind standalone and the four settings, and mirrors them in the stored plan", async () => {
	const remoteId = await remoteWorkflow(hub);
	const all = await sent(remoteId, "step.add", { step_key: "s1", kind: "standalone", description: "Review", use_subagent: true, ...wire() });
	assert.deepEqual(all, { step_key: "s1", kind: "standalone", description: "Review", use_subagent: false, ...wire() }, "use_subagent is false whatever the caller sends");
	const some = await sent(remoteId, "step.add", { step_key: "s2", kind: "standalone", description: "Inherits", standalone_model: null });
	assert.deepEqual(some, { step_key: "s2", kind: "standalone", description: "Inherits", use_subagent: false, standalone_model: null });
	const agent = await sent(remoteId, "step.add", { step_key: "s3", description: "Agent" });
	assert.deepEqual(agent, { step_key: "s3", description: "Agent" }, "an agent step is sent as before");

	const { steps, pending_commands } = await remote(remoteId);
	assert.deepEqual(steps.map((s) => [s.step_key, s.kind, s.use_subagent]), [["s1", "standalone", false], ["s2", "standalone", false], ["s3", "task", true]]);
	assert.deepEqual(pick(steps[0], WIRE), wire());
	assert.deepEqual(pick(steps[1], WIRE), wire(INHERITED));
	assertNoSettings(steps[2]);
	assert.deepEqual(pending_commands.filter((c) => c.type === "step.add").map((c) => c.payload), [all, some, agent]);
});

test("row 2: step.edit leaves an omitted setting alone, and a null makes it inherited", async () => {
	const remoteId = await remoteWorkflow(hub);
	await sent(remoteId, "step.add", { step_key: "s1", kind: "standalone", description: "Review", ...wire() });

	const text = await sent(remoteId, "step.edit", { step_key: "s1", description: "Review again" });
	assert.deepEqual(text, { step_key: "s1", description: "Review again" }, "nothing the caller did not say");
	let step = await remoteStep(remoteId, "s1");
	assert.equal(step.description, "Review again");
	assert.equal(step.kind, "standalone");
	assert.deepEqual(pick(step, WIRE), wire());

	const settings = await sent(remoteId, "step.edit", { step_key: "s1", standalone_model: "opus", standalone_permission_mode: null });
	assert.deepEqual(settings, { step_key: "s1", standalone_model: "opus", standalone_permission_mode: null });
	step = await remoteStep(remoteId, "s1");
	assert.deepEqual(pick(step, WIRE), wire(["claude", "opus", null, "docker"]));

	// The kind may be named again, and a subagent is never sent as true.
	const again = await sent(remoteId, "step.edit", { step_key: "s1", kind: "standalone", use_subagent: true, standalone_sandbox: null });
	assert.deepEqual(again, { step_key: "s1", kind: "standalone", use_subagent: false, standalone_sandbox: null });
	const bare = await sent(remoteId, "step.edit", { step_key: "s1", use_subagent: true });
	assert.deepEqual(bare, { step_key: "s1", use_subagent: false }, "the stored step is standalone");
	step = await remoteStep(remoteId, "s1");
	assert.deepEqual(pick(step, WIRE), wire(["claude", "opus", null, null]));
	assert.equal(step.use_subagent, false);
});

test("row 2: step.edit changes the kind only when it names one", async () => {
	const remoteId = await remoteWorkflow(hub);
	await sent(remoteId, "step.add", { step_key: "s1", description: "Agent", use_subagent: false });

	const toStandalone = await sent(remoteId, "step.edit", { step_key: "s1", kind: "standalone", standalone_model: "haiku" });
	assert.deepEqual(toStandalone, { step_key: "s1", kind: "standalone", use_subagent: false, standalone_model: "haiku" });
	let step = await remoteStep(remoteId, "s1");
	assert.equal(step.kind, "standalone");
	assert.deepEqual(pick(step, WIRE), wire([null, "haiku", null, null]));

	const toAgent = await sent(remoteId, "step.edit", { step_key: "s1", kind: "task" });
	assert.deepEqual(toAgent, { step_key: "s1", kind: "task" });
	step = await remoteStep(remoteId, "s1");
	assert.equal(step.kind, "task");
	assert.equal(step.use_subagent, true, "as on the hub, an agent step has a subagent unless told otherwise");
	assertNoSettings(step);

	// Its old settings are gone for good, not hidden.
	await sent(remoteId, "step.edit", { step_key: "s1", kind: "standalone" });
	assert.deepEqual(pick(await remoteStep(remoteId, "s1"), WIRE), wire(INHERITED));
});

test("row 2: the steps given with a remote create", async () => {
	const res = await createRemote(hub, {
		steps: [
			{ description: "Agent" },
			{ kind: "standalone", description: "Own settings", acceptance_criteria: "Done", use_subagent: true, ...wire() },
			{ kind: "standalone", description: "Inherits" },
		],
	});
	assert.equal(res.status, 201, JSON.stringify(res.body));
	assert.deepEqual(res.body.step_commands.map((c) => c.type), ["step.add", "step.add", "step.add"]);
	const [agent, own, inherits] = res.body.step_commands.map((c) => c.payload);
	assert.ok(!("kind" in agent), "an agent step is sent as before");
	assertNoSettings(agent);
	assert.equal(own.kind, "standalone");
	assert.equal(own.use_subagent, false);
	assert.equal(own.acceptance_criteria, "Done");
	assert.deepEqual(pick(own, WIRE), wire());
	assert.equal(inherits.kind, "standalone");
	assert.equal(inherits.use_subagent, false);

	const { steps } = await remote(res.body.remote_workflow.id);
	assert.deepEqual(steps.map((s) => [s.kind, s.use_subagent]), [["task", true], ["standalone", false], ["standalone", false]]);
	assert.deepEqual(pick(steps[1], WIRE), wire());
	assert.deepEqual(pick(steps[2], WIRE), wire(INHERITED));
});

test("row 2: workflow.create_with_steps sends them too", async () => {
	const remoteId = await remoteWorkflow(hub);
	const payload = await sent(remoteId, "workflow.create_with_steps", {
		name: "with steps",
		steps: [
			{ step_key: "a", description: "Agent" },
			{ step_key: "b", kind: "standalone", description: "Alone", use_subagent: true, ...wire() },
		],
	});
	assert.deepEqual(payload.steps, [
		{ step_key: "a", description: "Agent" },
		{ step_key: "b", kind: "standalone", description: "Alone", use_subagent: false, ...wire() },
	]);
});

test("row 2: a setting that could never be right, or on a step of another kind, is a 400 that enqueues nothing", async () => {
	const remoteId = await remoteWorkflow(hub);
	const queued = (await remote(remoteId)).pending_commands;
	const step = { step_key: "s1", description: "x" };
	const cases = [
		["step.add", { ...step, kind: "standalone", standalone_runner: "gemini" }],
		["step.add", { ...step, kind: "standalone", standalone_permission_mode: "yolo" }],
		["step.add", { ...step, kind: "standalone", standalone_sandbox: "vm" }],
		["step.add", { ...step, kind: "standalone", standalone_model: "" }],
		["step.add", { ...step, kind: "standalone", standalone_model: 7 }],
		["step.add", { ...step, kind: "parallel" }],
		["step.add", { ...step, standalone_model: "opus" }],
		["step.add", { ...step, kind: "task", standalone_model: "opus" }],
		["step.add", { ...step, kind: "command", pipeline_id: "p", standalone_sandbox: "docker" }],
		["step.edit", { step_key: "s1", standalone_sandbox: "vm" }],
		["step.edit", { step_key: "s1", kind: "parallel" }],
		["step.edit", { step_key: "s1", kind: "task", standalone_model: "opus" }],
		["workflow.create_with_steps", { name: "n", steps: [{ ...step, kind: "standalone", standalone_sandbox: "vm" }] }],
		["workflow.create_with_steps", { name: "n", steps: [{ ...step, kind: "parallel" }] }],
	];
	for (const [type, payload] of cases) {
		const res = await enqueue(remoteId, type, payload);
		assert.equal(res.status, 400, `${type} ${JSON.stringify(payload)}: ${JSON.stringify(res.body)}`);
	}
	const refused = await enqueue(remoteId, "step.add", { ...step, kind: "parallel" });
	assert.match(JSON.stringify(refused.body), /unknown step kind.*parallel.*task, command, standalone/);

	const before = await remoteWorkflowCount();
	for (const bad of [{ kind: "parallel" }, { kind: "command" }, { kind: "standalone", standalone_runner: "gemini" }, { standalone_model: "opus" }]) {
		const res = await createRemote(hub, { steps: [{ description: "x", ...bad }] });
		assert.equal(res.status, 400, JSON.stringify(bad));
	}
	assert.equal(await remoteWorkflowCount(), before);
	const after = await remote(remoteId);
	assert.deepEqual(after.steps, []);
	assert.deepEqual(after.pending_commands, queued);

	// A null is not a setting, so it may come along with any kind.
	assert.equal((await enqueue(remoteId, "step.add", { ...step, kind: "task", ...wire(INHERITED) })).status, 201);
});

test("row 2: the hub's refusal ends as a failed command with the hub's message", async () => {
	const own = await registerHub("Refusing hub");
	const remoteId = await remoteWorkflow(own);
	const added = await enqueue(remoteId, "step.add", { step_key: "s1", kind: "standalone", description: "Escalates", standalone_sandbox: "host" });
	assert.equal(added.status, 201, JSON.stringify(added.body));
	const commandId = added.body.command.id;
	let received = await poll(own);
	for (let i = 0; i < 5 && !received.some((c) => c.id === commandId); i++) {
		for (const c of received) await call(`/api/sync/commands/${c.id}/ack`, { method: "POST", headers: own.headers, body: { status: "applied", remote_id: remoteId } });
		received = await poll(own);
	}
	assert.ok(received.some((c) => c.id === commandId), "the hub received the step.add");

	const message = 'a standalone step may not have more privileges than its workflow (sandbox "host")';
	const ack = await call(`/api/sync/commands/${commandId}/ack`, { method: "POST", headers: own.headers, body: { status: "failed", remote_id: remoteId, error: { message } } });
	assert.equal(ack.status, 200, JSON.stringify(ack.body));
	assert.equal(ack.body.status, "failed");
	const pushed = await call("/api/sync/events", {
		method: "POST",
		headers: own.headers,
		body: { events: [{ id: randomUUID(), type: "command.ack", remote_id: remoteId, payload: { command_id: commandId, status: "failed", error: { message } } }] },
	});
	assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
	assert.deepEqual(pushed.body.rejected, []);

	const { events } = (await operator(`/api/sync/events?remote_id=${remoteId}`)).body;
	const failed = events.find((e) => e.type === "command.ack" && e.payload.command_id === commandId);
	assert.equal(failed.payload.status, "failed");
	assert.equal(failed.payload.error.message, message);
	assert.equal(db.getCommandById(commandId).status, "failed");
	assert.ok(!(await remote(remoteId)).pending_commands.some((c) => c.id === commandId));
	assert.deepEqual(await poll(own), [], "it is not sent again");
});

// ---- Row 3: the step_kinds capability --------------------------------------------

test("row 3: register and heartbeat say which step kinds a hub runs", async () => {
	const own = await registerHub("Upgrading hub", OLD_HUB);
	const kinds = async () => (await operator("/api/sync/clients")).body.clients.find((c) => c.id === own.id).capabilities.step_kinds;
	assert.deepEqual(await kinds(), []);
	await heartbeat(own, NEW_HUB);
	assert.deepEqual(await kinds(), ["task", "command", "standalone"]);
	// A heartbeat without capabilities changes nothing; one with them and no kinds is an older hub.
	await heartbeat(own);
	assert.deepEqual(await kinds(), ["task", "command", "standalone"]);
	await heartbeat(own, OLD_HUB);
	assert.deepEqual(await kinds(), []);
	// A kind this server does not know is no error.
	await heartbeat(own, { ...OLD_HUB, step_kinds: ["task", "parallel"] });
	assert.deepEqual(await kinds(), ["task", "parallel"]);
	assertStandaloneUnsupported(await createRemote(own, { steps: [{ kind: "standalone", description: "x" }] }), "step.add");
});

test("row 3: a hub that does not run standalone steps is never sent one: 409, and nothing is enqueued", async () => {
	const template = await createTemplate({ name: "QA-standalone mixed", steps: [{ description: "Agent" }, { kind: "standalone", description: "Alone" }] });
	for (const [name, capabilities] of [
		["Old hub", OLD_HUB],
		["Other kinds hub", { ...OLD_HUB, step_kinds: ["task", "command"] }],
	]) {
		const old = await registerHub(name, capabilities);
		const remoteId = await remoteWorkflow(old);
		await sent(remoteId, "step.add", { step_key: "s1", description: "Agent" });
		const before = await remoteWorkflowCount();
		const commandsBefore = (await remote(remoteId)).pending_commands;

		// A single step: added, edited into one, or given one of the settings.
		assertStandaloneUnsupported(await enqueue(remoteId, "step.add", { step_key: "s2", kind: "standalone", description: "x" }), "step.add", name);
		assertStandaloneUnsupported(await enqueue(remoteId, "step.edit", { step_key: "s1", kind: "standalone" }), "step.edit", name);
		assertStandaloneUnsupported(await enqueue(remoteId, "step.edit", { step_key: "s1", standalone_model: "opus" }), "step.edit", name);
		// A creation with steps.
		assertStandaloneUnsupported(await createRemote(old, { steps: [{ description: "Agent" }, { kind: "standalone", description: "x" }] }), "step.add", name);
		assertStandaloneUnsupported(
			await enqueue(remoteId, "workflow.create_with_steps", { name: "n", steps: [{ step_key: "a", kind: "standalone", description: "x" }] }),
			"workflow.create_with_steps",
			name,
		);
		// A template: created from, appended, or sent to the hub as a resource.
		assertStandaloneUnsupported(await createRemote(old, { template_id: template.id }), "step.add", name);
		assertStandaloneUnsupported(
			await operator(`/api/sync/remote-workflows/${remoteId}/steps/from-template`, { method: "POST", body: { template_id: template.id } }),
			"step.add",
			name,
		);
		assertStandaloneUnsupported(await enqueue(remoteId, "workflow.apply_template", { template_id: template.id }), "workflow.apply_template", name);
		const resource = { id: template.id, name: template.name, data: { steps: template.steps } };
		assertStandaloneUnsupported(await operator(`/api/sync/clients/${old.id}/templates`, { method: "POST", body: { resource } }), "template.upsert", name);
		assertStandaloneUnsupported(
			await operator(`/api/sync/clients/${old.id}/templates/import`, {
				method: "POST",
				body: { contract_version: "sync/v2", domain: "templates", resources: [{ id: "plain", name: "Plain", data: { steps: [{ description: "x" }] } }, resource] },
			}),
			"template.upsert",
			name,
		);

		// Nothing was queued, stored or mirrored.
		assert.equal(await remoteWorkflowCount(), before, name);
		const after = await remote(remoteId);
		assert.deepEqual(after.pending_commands, commandsBefore, name);
		assert.deepEqual(after.steps.map((s) => [s.step_key, s.kind]), [["s1", "task"]], name);
		assert.deepEqual((await operator(`/api/sync/clients/${old.id}/templates`)).body.resources, [], name);

		// Every other step works as before.
		await sent(remoteId, "step.edit", { step_key: "s1", description: "Agent, edited", ...wire(INHERITED) });
		assert.equal((await createRemote(old, { steps: [{ description: "Agent" }] })).status, 201, name);
	}
});

test("row 3: the same requests are accepted for a hub that runs them", async () => {
	const own = await registerHub("New hub");
	const template = await createTemplate({ name: "QA-standalone accepted", steps: [{ description: "Agent" }, { kind: "standalone", description: "Alone", ...camel() }] });
	const remoteId = await remoteWorkflow(own);
	await sent(remoteId, "step.add", { step_key: "s1", kind: "standalone", description: "x" });
	await sent(remoteId, "step.edit", { step_key: "s1", standalone_model: "opus" });

	// From a template: the template's camelCase settings travel as the wire's snake_case ones.
	const created = await createRemote(own, { template_id: template.id });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const [agent, alone] = created.body.step_commands.map((c) => c.payload);
	assert.ok(!("kind" in agent));
	assertNoSettings(agent);
	assert.equal(alone.kind, "standalone");
	assert.equal(alone.use_subagent, false);
	assert.deepEqual(pick(alone, [...WIRE, ...CAMEL]), wire());

	const appended = await operator(`/api/sync/remote-workflows/${remoteId}/steps/from-template`, { method: "POST", body: { template_id: template.id } });
	assert.equal(appended.status, 201, JSON.stringify(appended.body));
	assert.deepEqual(appended.body.steps.map((s) => s.kind), ["standalone", "task", "standalone"]);
	assert.deepEqual(pick(appended.body.steps[2], WIRE), wire());

	const resource = { id: template.id, name: template.name, data: { steps: template.steps } };
	const upsert = await operator(`/api/sync/clients/${own.id}/templates`, { method: "POST", body: { resource } });
	assert.equal(upsert.status, 201, JSON.stringify(upsert.body));
	assert.deepEqual(pick(upsert.body.command.payload.resource.data.steps[1], ["kind", ...CAMEL]), { kind: "standalone", ...camel() });
});

test("row 3: a hub that went back to an older version cannot have its standalone steps edited", async () => {
	const own = await registerHub("Downgraded hub");
	const remoteId = await remoteWorkflow(own);
	await sent(remoteId, "step.add", { step_key: "s1", kind: "standalone", description: "x" });
	await heartbeat(own, OLD_HUB);
	assertStandaloneUnsupported(await enqueue(remoteId, "step.edit", { step_key: "s1", description: "y" }), "step.edit");
	assert.equal((await remoteStep(remoteId, "s1")).description, "x");
	// It can still become an agent step.
	await sent(remoteId, "step.edit", { step_key: "s1", kind: "task" });
});

// ---- Row 4: templates --------------------------------------------------------------

const TEMPLATE_STEPS = [
	{ description: "Agent", useSubagent: false },
	{ kind: "standalone", description: "Own settings", acceptanceCriteria: "Reviewed", ...camel() },
	{ kind: "standalone", description: "Inherits" },
];

function assertTemplateSteps(steps, message, agentKind) {
	assert.equal(steps.length, 3, message);
	assert.equal(steps[0].kind, agentKind, `${message}: the agent step`);
	assertNoSettings(steps[0], message);
	assert.deepEqual(pick(steps[1], ["kind", "useSubagent", "acceptanceCriteria", ...CAMEL]), { kind: "standalone", useSubagent: false, acceptanceCriteria: "Reviewed", ...camel() }, message);
	assert.deepEqual(pick(steps[2], ["kind", "useSubagent", ...CAMEL]), { kind: "standalone", useSubagent: false, ...camel(INHERITED) }, message);
}

test("row 4: a template keeps standalone steps through save, edit, export and import", async () => {
	const template = await createTemplate({ name: "QA-standalone template", steps: TEMPLATE_STEPS });
	assertTemplateSteps(template.steps, "created");
	assertTemplateSteps((await operator(`/api/templates/${template.id}`)).body.template.steps, "read");

	// Renaming it does not touch the steps; saving them back as read changes nothing.
	const renamed = await operator(`/api/templates/${template.id}`, { method: "PATCH", body: { name: "QA-standalone renamed" } });
	assertTemplateSteps(renamed.body.template.steps, "renamed");
	const saved = await operator(`/api/templates/${template.id}`, { method: "PATCH", body: { steps: renamed.body.template.steps } });
	assert.equal(saved.status, 200, JSON.stringify(saved.body));
	assertTemplateSteps(saved.body.template.steps, "saved back");

	const exported = await operator(`/api/templates/${template.id}/export`);
	assert.equal(exported.status, 200);
	const [entry] = exported.body.templates;
	assertTemplateSteps(entry.steps, "exported", "task");

	const imported = await operator("/api/templates/import", { method: "POST", body: { ...exported.body, templates: [{ ...entry, name: "QA-standalone copy" }] } });
	assert.equal(imported.status, 201, JSON.stringify(imported.body));
	assertTemplateSteps(imported.body.templates[0].steps, "imported");
	assertTemplateSteps((await operator(`/api/templates/${imported.body.templates[0].id}`)).body.template.steps, "imported, read");
});

test("row 4: a bundle written by a hub imports whole, with settings the dashboard does not offer", async () => {
	const hubStep = {
		kind: "standalone",
		description: "From the hub",
		acceptanceCriteria: null,
		manualReview: false,
		useSubagent: true,
		maxRetries: 2,
		retryIntervalSeconds: 0,
		pipelineInputs: null,
		...camel(["cursor", "gpt-5", "bypassPermissions", "host"]),
	};
	const imported = await operator("/api/templates/import", {
		method: "POST",
		body: { kind: "target.templates", schemaVersion: 2, templates: [{ name: "QA-standalone from hub", tags: [], steps: [hubStep] }] },
	});
	assert.equal(imported.status, 201, JSON.stringify(imported.body));
	const [step] = imported.body.templates[0].steps;
	assert.deepEqual(pick(step, ["kind", "useSubagent", "maxRetries", ...CAMEL]), { kind: "standalone", useSubagent: false, maxRetries: 2, ...camel(["cursor", "gpt-5", "bypassPermissions", "host"]) });
});

test("row 4: a step of a kind this server does not know is refused with a clear message", async () => {
	const template = await createTemplate({ name: "QA-standalone kinds", steps: [{ description: "Agent" }] });
	const countTemplates = async () => (await operator("/api/templates?limit=500")).body.templates.length;
	const before = await countTemplates();
	const clear = /unknown step kind.*parallel.*task, command, standalone/;
	const steps = [{ description: "fine" }, { kind: "parallel", description: "from the future" }];

	const created = await operator("/api/templates", { method: "POST", body: { name: "QA-standalone future", steps } });
	assert.equal(created.status, 422, JSON.stringify(created.body));
	assert.match(JSON.stringify(created.body), clear);
	const edited = await operator(`/api/templates/${template.id}`, { method: "PATCH", body: { steps } });
	assert.equal(edited.status, 422, JSON.stringify(edited.body));
	assert.match(JSON.stringify(edited.body), clear);
	assert.deepEqual((await operator(`/api/templates/${template.id}`)).body.template.steps.map((s) => s.description), ["Agent"]);
	// Every shape a bundle can have.
	const entry = { name: "QA-standalone future", steps };
	for (const bundle of [{ kind: "target.templates", schemaVersion: 2, templates: [entry] }, { templates: [entry] }, [entry], entry]) {
		const imported = await operator("/api/templates/import", { method: "POST", body: bundle });
		assert.equal(imported.status, 422, JSON.stringify(imported.body));
		assert.match(JSON.stringify(imported.body), clear);
		assert.match(JSON.stringify(imported.body), /QA-standalone future.*step 2/);
	}
	assert.equal(await countTemplates(), before);
	// And when nothing validated the steps before they are stored.
	assert.throws(() => db.createTemplate({ name: "QA-standalone future", steps }), (err) => err.statusCode === 422 && clear.test(JSON.stringify(err.errors)));
	assert.throws(() => db.updateTemplate(template.id, { steps }), (err) => err.statusCode === 422);

	// The known kinds, and a step that names none, are no such thing.
	const named = await createTemplate({ name: "QA-standalone known", steps: [{ kind: "task", description: "a" }, { description: "b" }, { kind: "standalone", description: "c" }] });
	assert.deepEqual(named.steps.map((s) => s.kind), [undefined, undefined, "standalone"]);
	for (const bad of [{ standaloneRunner: "gemini" }, { standalonePermissionMode: "yolo" }, { standaloneSandbox: "vm" }, { standaloneModel: "" }]) {
		const res = await operator("/api/templates", { method: "POST", body: { name: "QA-standalone bad", steps: [{ kind: "standalone", description: "x", ...bad }] } });
		assert.equal(res.status, 422, JSON.stringify(bad));
	}
});

/** A hub linked to the admin's account, which is what may pull the catalog. */
async function registerLinkedHub(id, capabilities) {
	const secret = `${id}-secret`;
	const owner = db.getAuthUserByEmail(DEFAULT_ADMIN_EMAIL);
	const pollingCredentialHash = hashToken(`${id}-poll`);
	db.createDeviceLinkRequest({ id, deviceName: id, publicKey: `ed25519-${id}`, scopes: ["ingest:write", "sync:write"], pollingCredentialHash, expiresAt: at(3_600_000) });
	db.decideDeviceLinkRequest({ requestId: id, ownerUserId: owner.id, decision: "approved", decidedAt: at() });
	db.consumeDeviceLinkRequest({ requestId: id, pollingCredentialHash, deviceId: `dev-${id}`, deviceSecretHash: hashToken(secret), consumedAt: at() });
	const headers = { authorization: `Target-Device v1 dev-${id}.${secret}` };
	const reg = await call("/api/sync/register", { method: "POST", headers, body: { name: id, capabilities } });
	assert.equal(reg.status, 201, JSON.stringify(reg.body));
	return headers;
}

test("row 4: the catalog a hub pulls carries standalone steps, and leaves those templates out for a hub without them", async () => {
	const standalone = await createTemplate({ name: "QA-standalone catalog", steps: TEMPLATE_STEPS });
	const plain = await createTemplate({ name: "QA-standalone plain", steps: [{ description: "Agent" }] });

	const newHub = await call("/api/sync/catalog", { headers: await registerLinkedHub("sa-catalog-new", NEW_HUB) });
	assert.equal(newHub.status, 200, JSON.stringify(newHub.body));
	assertTemplateSteps(newHub.body.templates.find((t) => t.id === standalone.id).data.steps, "pulled");
	assert.ok(newHub.body.templates.some((t) => t.id === plain.id));

	const oldHub = await call("/api/sync/catalog", { headers: await registerLinkedHub("sa-catalog-old", OLD_HUB) });
	assert.equal(oldHub.status, 200);
	assert.ok(!oldHub.body.templates.some((t) => t.id === standalone.id), "it would run the step in the main conversation");
	assert.ok(oldHub.body.templates.some((t) => t.id === plain.id));
});

test("row 4: a template a hub reports keeps its standalone steps in the mirror", async () => {
	const own = await registerHub("Reporting hub");
	const data = { tags: [], steps: [{ kind: "standalone", description: "From the hub", useSubagent: false, ...camel(["copilot", null, "dontAsk", "host"]) }] };
	const pushed = await call("/api/sync/events", {
		method: "POST",
		headers: own.headers,
		body: { events: [{ id: randomUUID(), type: "template.upserted", payload: { resource: { id: "hub-tpl", name: "QA-standalone hub template", data } } }] },
	});
	assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
	const { resources } = (await operator(`/api/sync/clients/${own.id}/templates`)).body;
	assert.deepEqual(resources.find((r) => r.id === "hub-tpl").data, data);
	const exported = await operator(`/api/sync/clients/${own.id}/templates/export`);
	assert.deepEqual(exported.body.resources.find((r) => r.id === "hub-tpl").data, data);
});

// ---- Row 5: usage --------------------------------------------------------------------

const usage = (input, output, extra = {}) => ({
	input_tokens: input,
	output_tokens: output,
	input_tokens_uncached: input,
	cache_creation: 0,
	cache_read: 0,
	context_tokens: input,
	context_window: 200_000,
	context_pct: 1,
	turns: 1,
	compacted: false,
	...extra,
});

test("row 5: the main conversation is never a standalone step's session; its usage is listed apart and the totals include both", async () => {
	const wf = "wf-sa-usage";
	await ingest("inst-sa-usage", [
		ev("workflow.created", wf, { name: "usage wf", agent: "claude" }),
		ev("usage.snapshot", wf, usage(1000, 100, { model: "opus", cost_usd: 1, agent: "claude" }), { sessionId: "main" }),
	]);
	// The standalone steps report later, so each one is the newest session of the workflow.
	await ingest("inst-sa-usage", [
		ev("usage.snapshot", wf, usage(40, 4, { model: "haiku", cost_usd: 0.1, agent: "cursor", standalone: true, step_id: "step-b" }), { sessionId: "alone-1" }),
		ev("conversation.snapshot", wf, { agent: "cursor", messages: [], standalone: true, step_id: "step-b" }, { sessionId: "alone-1" }),
	]);
	await ingest("inst-sa-usage", [
		ev("usage.snapshot", wf, usage(50, 5, { model: "haiku", cost_usd: 0.25, agent: "cursor", standalone: true, step_id: "step-b" }), { sessionId: "alone-1" }),
		ev("usage.snapshot", wf, usage(7, 1, { model: "sonnet", cost_usd: 0.5, agent: "copilot", standalone: true, step_id: "step-c" }), { sessionId: "alone-2" }),
	]);

	const detail = await workflow(wf);
	const main = detail.usage.sessions;
	assert.equal(main.length, 1, "only the workflow's own conversation");
	assert.equal(main[0].sessionId, "main");
	assert.equal(main[0].model, "opus");
	assert.equal(main[0].contextTokens, 1000, "the context meter is the main conversation's");
	assert.ok(!("standalone" in main[0]) && !("stepId" in main[0]));

	const alone = detail.usage.standaloneSessions;
	assert.deepEqual(
		alone.map((s) => [s.sessionId, s.standalone, s.stepId, s.model, s.inputTokens, s.costUsd]).sort(),
		[
			["alone-1", true, "step-b", "haiku", 50, 0.25],
			["alone-2", true, "step-c", "sonnet", 7, 0.5],
		],
	);
	assert.equal(detail.usage.inputTokens, 1057);
	assert.equal(detail.usage.outputTokens, 106);
	assert.equal(detail.usage.costUsd, 1.75);

	// The totals of the list and of the stats include both too.
	assert.deepEqual((await listedWorkflow(wf)).tokens, { input: 1057, output: 106 });
	const stats = (await operator(`/api/stats?workflow=${wf}`)).body;
	assert.equal(stats.usage.inputTokens, 1057);
	assert.equal(stats.usage.outputTokens, 106);

	// A standalone step's agent is not the workflow's agent (the list and the detail keep claude), but the
	// agents that ran its standalone steps worked on the workflow: the filter finds it by each (contract S1).
	assert.equal(detail.workflow.agent, "claude");
	assert.equal((await listedWorkflow(wf)).agent, "claude");
	assert.ok(stats.agents.includes("cursor") && stats.agents.includes("copilot"), "the agent filter's options include the standalone steps' agents");
	const byAgent = (agent) => operator(`/api/workflows?limit=200&agent=${agent}`).then((r) => r.body.workflows.map((w) => w.workflowId));
	assert.ok((await byAgent("claude")).includes(wf));
	assert.ok((await byAgent("cursor")).includes(wf), "cursor ran a standalone step of the workflow");
	assert.ok((await byAgent("copilot")).includes(wf), "copilot ran another one");

	// The events themselves keep the mark and the step.
	const { events } = (await operator(`/api/events?workflow=${wf}&limit=50`)).body;
	const snapshot = events.find((e) => e.kind === "conversation.snapshot");
	assert.equal(snapshot.data.standalone, true);
	assert.equal(snapshot.data.step_id, "step-b");
	assert.equal(snapshot.sessionId, "alone-1");
});

test("row 5: before the main conversation starts, a workflow has no main session", async () => {
	const wf = "wf-sa-usage-first";
	await ingest("inst-sa-usage", [
		ev("workflow.created", wf, { name: "alone first" }),
		ev("usage.snapshot", wf, usage(50, 5, { standalone: true, step_id: "step-a" }), { sessionId: "alone" }),
	]);
	const { usage: reported } = await workflow(wf);
	assert.deepEqual(reported.sessions, []);
	assert.deepEqual(reported.standaloneSessions.map((s) => [s.sessionId, s.stepId]), [["alone", "step-a"]]);
	assert.equal(reported.inputTokens, 50);
});

test("row 5: events without the mark behave as before", async () => {
	const wf = "wf-sa-usage-old";
	await ingest("inst-sa-usage", [
		ev("workflow.created", wf, { name: "unmarked" }),
		ev("usage.snapshot", wf, usage(10, 1, { agent: "claude" }), { sessionId: "one" }),
	]);
	await ingest("inst-sa-usage", [
		ev("usage.snapshot", wf, usage(20, 2, { agent: "free-code", step_id: "s", standalone: false }), { sessionId: "two" }),
	]);
	const detail = await workflow(wf);
	assert.deepEqual(detail.usage.sessions.map((s) => s.sessionId), ["two", "one"], "every session, the newest first");
	assert.deepEqual(detail.usage.standaloneSessions, []);
	assert.equal(detail.usage.inputTokens, 30);
	assert.equal(detail.workflow.agent, "free-code", "the last agent that was announced");
});

// ---- Scheduled runs ----------------------------------------------------------------------

test("schedule.instance_created: the next run of a scheduled workflow keeps its standalone steps", async () => {
	const schedule = { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid" };
	const series = await createRemote(hub, { agent: "claude", schedule });
	assert.equal(series.status, 201, JSON.stringify(series.body));
	const remoteId = randomUUID();
	const base = { acceptance_criteria: null, manual_review: false, max_retries: 0, retry_interval_seconds: 0 };
	const event = {
		id: `instance-created:${remoteId}`,
		type: "schedule.instance_created",
		remote_id: remoteId,
		payload: {
			series_id: series.body.series.id,
			previous_remote_id: series.body.remote_workflow.id,
			name: "QA-standalone · 2",
			scheduled_for: "2026-12-20T08:00:00.000Z",
			schedule: { ...schedule, include_previous: true },
			agent: "claude",
			sandbox: "docker",
			conversation_context: null,
			steps: [
				{ ...base, step_key: "s1", description: "Agent", use_subagent: true },
				{ ...base, step_key: "s2", description: "Own settings", use_subagent: false, kind: "standalone", ...wire() },
				{ ...base, step_key: "s3", description: "Inherits", use_subagent: false, kind: "standalone", ...wire(INHERITED) },
			],
			tcp_selections: [],
			resource_selections: [],
		},
	};
	const res = await call("/api/sync/events", { method: "POST", headers: hub.headers, body: { events: [event] } });
	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.deepEqual(res.body.rejected, []);

	const { steps } = await remote(remoteId);
	assert.deepEqual(steps.map((s) => [s.step_key, s.kind, s.use_subagent]), [["s1", "task", true], ["s2", "standalone", false], ["s3", "standalone", false]]);
	assertNoSettings(steps[0]);
	assert.deepEqual(pick(steps[1], WIRE), wire());
	assert.deepEqual(pick(steps[2], WIRE), wire(INHERITED));
});
