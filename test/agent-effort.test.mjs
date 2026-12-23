/**
 * Effort levels on the server (efforts.mjs): the recovery effort of a workflow, the
 * effort of a standalone step and the templates that carry it. Each path is checked
 * from the request to storage, to the command the hub receives and to the answer; then
 * the refusals, the read model, and a database that the code of main wrote.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { authed, DEFAULT_ADMIN_EMAIL, login } from "./helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "target-agent-effort-"));

// The upgrade check: a database that the code of main wrote (commit cddff59, before efforts). It is committed as a
// fixture, so the test needs no branch: test/fixtures/agent-effort/main-written.db. Main's db.mjs made it with
// createRemoteWorkflow and upsertRemoteStep (the workflow `wf-old` and its two steps), and it has no effort columns.
// This file then runs on a copy of it.
const dbPath = path.join(tmpRoot, "main-written", "t.db");
fs.mkdirSync(path.dirname(dbPath));
fs.copyFileSync(path.join(REPO, "test", "fixtures", "agent-effort", "main-written.db"), dbPath);

process.env.TARGET_SERVER_DB = dbPath;
process.env.TARGET_DEVICE_LINKING_MODE = "optional";
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
const { hashToken } = await import("../auth.mjs");
const { ALL_EFFORT_LEVELS, effortProblem, runnerEfforts } = await import("../efforts.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
	server.close();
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

const operator = (pathname, opts = {}) => call(pathname, { ...opts, headers: authed(cookie) });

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

const ev = (kind, workflowId, data, { offsetMs = 0 } = {}) => ({ id: randomUUID(), kind, workflow_id: workflowId, created_at: at(offsetMs), data });

async function workflow(workflowId) {
	const res = await operator(`/api/workflows/${workflowId}`);
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
}

async function listedWorkflow(workflowId) {
	const res = await operator("/api/workflows?limit=500");
	assert.equal(res.status, 200);
	return res.body.workflows.find((w) => w.workflowId === workflowId);
}

// ---- Hub helpers -------------------------------------------------------------

const COMMANDS = [
	"workflow.create",
	"workflow.create_with_steps",
	"workflow.set_context",
	"workflow.apply_template",
	"step.add",
	"step.edit",
	"template.upsert",
	"template.delete",
];
const RESOURCES = { version: 2, templates: true, tcp_tools: true, resource_sets: true };
const RUNNER_IDS = ["claude", "copilot", "cursor", "codex", "free-code"];
const HUB = {
	commands: COMMANDS,
	resources: RESOURCES,
	runners: RUNNER_IDS.map((id) => ({ id, installed: true })),
	step_kinds: ["task", "command", "standalone"],
};

async function registerHub(name, capabilities = HUB) {
	const reg = await call("/api/sync/register", { method: "POST", body: { name, capabilities } });
	assert.equal(reg.status, 201, JSON.stringify(reg.body));
	return { id: reg.body.client_id, headers: { authorization: `Bearer ${reg.body.client_token}` } };
}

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

const hub = await registerHub("Agent effort hub");

const createRemote = (body) => operator("/api/sync/remote-workflows", { method: "POST", body: { client_id: hub.id, name: "QA-effort", ...body } });
const remote = async (remoteId) => {
	const res = await operator(`/api/sync/remote-workflows/${remoteId}`);
	assert.equal(res.status, 200, JSON.stringify(res.body));
	return res.body;
};
const remoteWorkflowCount = async () => (await operator("/api/sync/remote-workflows")).body.remote_workflows.length;
const templateCount = async () => (await operator("/api/templates?limit=500")).body.templates.length;
const enqueue = (remoteId, type, payload) => operator(`/api/sync/remote-workflows/${remoteId}/commands`, { method: "POST", body: { type, payload } });

/** Queues a command and returns the payload the hub will receive. */
async function sent(remoteId, type, payload) {
	const res = await enqueue(remoteId, type, payload);
	assert.equal(res.status, 201, JSON.stringify(res.body));
	return res.body.command.payload;
}

/** Asserts a refusal: 400, the field and a message that says why, and the message text. */
function assertRefused(res, field, pattern, message) {
	assert.equal(res.status, 400, `${message}: ${JSON.stringify(res.body)}`);
	const [err] = res.body.errors;
	assert.ok(err, `${message}: an error is named`);
	assert.equal(err.field, field, message);
	assert.match(err.message, pattern, message);
}

// ---- The rules, as functions -------------------------------------------------

test("the levels of each runner, and what is refused for a level", () => {
	assert.deepEqual(ALL_EFFORT_LEVELS, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(runnerEfforts("claude"), ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(runnerEfforts("codex"), ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(runnerEfforts("copilot"), ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(runnerEfforts("cursor"), []);
	assert.deepEqual(runnerEfforts("free-code"), []);
	assert.deepEqual(runnerEfforts("no-such-runner"), []);

	assert.equal(effortProblem("claude", "high"), null);
	assert.equal(effortProblem("copilot", "none"), null);
	assert.equal(effortProblem("claude", null), null, "blank is the CLI default");
	assert.equal(effortProblem("cursor", ""), null, "blank is the CLI default");
	assert.equal(effortProblem(null, "minimal"), null, "no runner named: a level some runner has");
	assert.match(effortProblem("claude", "minimal"), /^effort level "minimal" is not a level of claude/);
	assert.match(effortProblem("cursor", "high"), /^cursor takes no effort level/);
	assert.match(effortProblem("free-code", "high"), /^free-code takes no effort level/);
	assert.match(effortProblem("claude", "turbo"), /^unknown effort level "turbo"/);
	assert.match(effortProblem(null, "turbo"), /^unknown effort level "turbo" \(the levels are: none, minimal/);
});

// ---- Remote create ------------------------------------------------------------

test("remote create: the recovery effort and each standalone step's effort reach storage, the hub's commands and the answer", async () => {
	const res = await createRemote({
		name: "QA-effort create",
		agent: "claude",
		recovery_effort: "high",
		steps: [
			{ kind: "standalone", description: "Review", standalone_runner: "claude", standalone_effort: "xhigh" },
			{ kind: "standalone", description: "Inherits", standalone_effort: null },
			{ description: "Agent" },
		],
	});
	assert.equal(res.status, 201, JSON.stringify(res.body));
	assert.equal(res.body.remote_workflow.recovery_effort, "high", "the answer to the create");
	assert.equal(res.body.command.payload.recovery_effort, "high", "the hub's workflow.create");
	assert.deepEqual(
		res.body.step_commands.map((c) => c.payload.standalone_effort),
		["xhigh", null, undefined],
		"each step.add carries its effort; an agent step has none",
	);

	const { remote_workflow: stored, steps, pending_commands: pending } = await remote(res.body.remote_workflow.id);
	assert.equal(stored.recovery_effort, "high", "the stored workflow");
	assert.deepEqual(steps.map((s) => [s.step_key, s.kind, s.standalone_effort]), [
		["step-1", "standalone", "xhigh"],
		["step-2", "standalone", null],
		["step-3", "task", undefined],
	]);
	assert.deepEqual(
		pending.filter((c) => c.type === "step.add").map((c) => c.payload.standalone_effort),
		["xhigh", null, undefined],
		"what the hub is sent",
	);
});

test("remote create without efforts reads null and sends no effort, as before", async () => {
	const res = await createRemote({ name: "QA-effort none", agent: "claude", steps: [{ kind: "standalone", description: "Plain", standalone_runner: "claude" }] });
	assert.equal(res.status, 201, JSON.stringify(res.body));
	assert.equal(res.body.remote_workflow.recovery_effort, null);
	assert.ok(!("recovery_effort" in res.body.command.payload));
	assert.ok(!("standalone_effort" in res.body.step_commands[0].payload));
	const { remote_workflow: stored, steps } = await remote(res.body.remote_workflow.id);
	assert.equal(stored.recovery_effort, null);
	assert.equal(steps[0].standalone_effort, null);
});

// ---- Remote step commands ----------------------------------------------------

test("step add, edit and clear: the effort is what the hub is sent and what is stored, an omitted one is kept", async () => {
	const remoteId = (await createRemote({ name: "QA-effort steps", agent: "claude" })).body.remote_workflow.id;
	const stepEffort = async (stepKey) => (await remote(remoteId)).steps.find((s) => s.step_key === stepKey)?.standalone_effort;

	const added = await sent(remoteId, "step.add", { step_key: "s1", kind: "standalone", description: "Review", standalone_runner: "claude", standalone_effort: "high" });
	assert.equal(added.standalone_effort, "high", "the command");
	assert.equal(await stepEffort("s1"), "high", "the storage and the answer");

	const text = await sent(remoteId, "step.edit", { step_key: "s1", description: "Review again" });
	assert.deepEqual(text, { step_key: "s1", description: "Review again" }, "an edit that omits the effort sends none");
	assert.equal(await stepEffort("s1"), "high", "and keeps the stored one");

	const changed = await sent(remoteId, "step.edit", { step_key: "s1", standalone_effort: "low" });
	assert.equal(changed.standalone_effort, "low");
	assert.equal(await stepEffort("s1"), "low");

	const cleared = await sent(remoteId, "step.edit", { step_key: "s1", standalone_effort: null });
	assert.equal(cleared.standalone_effort, null, "an explicit null is sent to clear it");
	assert.equal(await stepEffort("s1"), null);

	await sent(remoteId, "step.edit", { step_key: "s1", standalone_effort: "max" });
	const blank = await sent(remoteId, "step.edit", { step_key: "s1", standalone_effort: "   " });
	assert.equal(blank.standalone_effort, null, "a blank effort is the CLI default: cleared");
	assert.equal(await stepEffort("s1"), null);

	// A runner change in the same edit is judged with the effort it carries.
	await sent(remoteId, "step.edit", { step_key: "s1", standalone_effort: "minimal", standalone_runner: "copilot" });
	assert.equal(await stepEffort("s1"), "minimal", "minimal is a level of copilot");
	const kept = await sent(remoteId, "step.edit", { step_key: "s1", standalone_model: "opus" });
	assert.deepEqual(kept, { step_key: "s1", standalone_model: "opus" });
	assert.equal(await stepEffort("s1"), "minimal", "a setting the edit leaves out is kept");
});

// ---- Templates ----------------------------------------------------------------

test("templates: create, edit, export, import, steps from a template and the catalog a hub pulls keep the effort", async () => {
	const created = await operator("/api/templates", {
		method: "POST",
		body: {
			name: "QA-effort template",
			steps: [
				{ kind: "standalone", description: "Own", standaloneRunner: "claude", standaloneModel: "sonnet", standaloneEffort: "high" },
				{ kind: "standalone", description: "Inherits" },
				{ description: "Agent" },
			],
		},
	});
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const id = created.body.template.id;
	const efforts = (steps) => steps.map((s) => s.standaloneEffort);
	assert.deepEqual(efforts(created.body.template.steps), ["high", null, undefined], "create");
	assert.deepEqual(efforts((await operator(`/api/templates/${id}`)).body.template.steps), ["high", null, undefined], "read");

	const edited = await operator(`/api/templates/${id}`, {
		method: "PATCH",
		body: { steps: [{ kind: "standalone", description: "Own", standaloneRunner: "claude", standaloneEffort: "max" }, { kind: "standalone", description: "Inherits", standaloneEffort: null }, { description: "Agent" }] },
	});
	assert.equal(edited.status, 200, JSON.stringify(edited.body));
	assert.deepEqual(efforts(edited.body.template.steps), ["max", null, undefined], "edit");

	const exported = await operator(`/api/templates/${id}/export`);
	assert.equal(exported.status, 200);
	const [entry] = exported.body.templates;
	assert.deepEqual(efforts(entry.steps), ["max", null, undefined], "export");

	const imported = await operator("/api/templates/import", { method: "POST", body: { ...exported.body, templates: [{ ...entry, name: "QA-effort copy" }] } });
	assert.equal(imported.status, 201, JSON.stringify(imported.body));
	assert.deepEqual(efforts(imported.body.templates[0].steps), ["max", null, undefined], "import");

	const remoteId = (await createRemote({ name: "QA-effort from template", agent: "claude" })).body.remote_workflow.id;
	const applied = await operator(`/api/sync/remote-workflows/${remoteId}/steps/from-template`, { method: "POST", body: { template_id: id } });
	assert.equal(applied.status, 201, JSON.stringify(applied.body));
	assert.deepEqual(applied.body.commands.map((c) => c.payload.standalone_effort), ["max", null, undefined], "the step.add commands");
	assert.deepEqual(applied.body.steps.map((s) => s.standalone_effort), ["max", null, undefined], "the answer");
	assert.equal((await remote(remoteId)).steps[0].standalone_effort, "max", "the storage");

	const catalogHub = await registerLinkedHub("effort-catalog", HUB);
	const catalog = await call("/api/sync/catalog", { headers: catalogHub });
	assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
	const pulled = catalog.body.templates.find((t) => t.id === id);
	assert.deepEqual(efforts(pulled.data.steps), ["max", null, undefined], "the catalog a hub pulls");
});

// ---- Refusals -----------------------------------------------------------------

test("a template's effort that can never be right is 400 with the reason, and stores nothing", async () => {
	const before = await templateCount();
	const cases = [
		[{ description: "Agent", standaloneEffort: "high" }, "steps.0.standaloneEffort", /^only a standalone step has this setting/],
		[{ kind: "standalone", description: "Claude", standaloneRunner: "claude", standaloneEffort: "minimal" }, "steps.0.standaloneEffort", /^effort level "minimal" is not a level of claude/],
		[{ kind: "standalone", description: "Cursor", standaloneRunner: "cursor", standaloneEffort: "high" }, "steps.0.standaloneEffort", /^cursor takes no effort level/],
		[{ kind: "standalone", description: "Free", standaloneRunner: "free-code", standaloneEffort: "low" }, "steps.0.standaloneEffort", /^free-code takes no effort level/],
		[{ kind: "standalone", description: "Typo", standaloneRunner: "claude", standaloneEffort: "turbo" }, "steps.0.standaloneEffort", /^unknown effort level "turbo"/],
		[{ kind: "command", pipelineId: "p-1", description: "Run", standaloneEffort: "high" }, "steps.0.standaloneEffort", /^only a standalone step has this setting/],
	];
	for (const [step, field, pattern] of cases) {
		const res = await operator("/api/templates", { method: "POST", body: { name: `QA-effort refused ${randomUUID().slice(0, 8)}`, steps: [step] } });
		assert.equal(res.status, 400, JSON.stringify(res.body));
		assert.equal(res.body.errors[0].field, field);
		assert.match(res.body.errors[0].message, pattern);
	}
	assert.equal(await templateCount(), before, "nothing is stored");

	// The same from a bundle: refused as a whole.
	const bundle = await operator("/api/templates/import", {
		method: "POST",
		body: { kind: "target.templates", schemaVersion: 2, templates: [{ name: "QA-effort bundle", tags: [], steps: [{ kind: "standalone", description: "Claude", standaloneRunner: "claude", standaloneEffort: "minimal" }] }] },
	});
	assert.equal(bundle.status, 400, JSON.stringify(bundle.body));
	assert.match(bundle.body.errors[0].message, /not a level of claude/);
	assert.equal(await templateCount(), before, "a bundle stores nothing either");
});

test("remote create refuses a level that is not right, and stores nothing", async () => {
	const before = await remoteWorkflowCount();
	assertRefused(
		await createRemote({ name: "QA-effort bad step", agent: "claude", steps: [{ kind: "standalone", description: "x", standalone_runner: "claude", standalone_effort: "minimal" }] }),
		"steps.0.standalone_effort",
		/^effort level "minimal" is not a level of claude/,
		"a level of another agent",
	);
	assertRefused(
		await createRemote({ name: "QA-effort cursor", agent: "cursor", recovery_effort: "high" }),
		"recovery_effort",
		/^cursor takes no effort level/,
		"the recovery effort of cursor",
	);
	assertRefused(
		await createRemote({ name: "QA-effort recovery", agent: "claude", recovery_effort: "minimal" }),
		"recovery_effort",
		/^effort level "minimal" is not a level of claude/,
		"the recovery effort names another agent's level",
	);
	assertRefused(
		await createRemote({ name: "QA-effort typo", recovery_effort: "turbo" }),
		"recovery_effort",
		/^unknown effort level "turbo"/,
		"an unknown recovery level with no agent named",
	);
	assertRefused(
		await createRemote({ name: "QA-effort agent step", agent: "claude", steps: [{ description: "Agent", standalone_effort: "high" }] }),
		"steps.0.standalone_effort",
		/^only a standalone step has this setting/,
		"an effort on an agent step",
	);
	assert.equal(await remoteWorkflowCount(), before, "no remote workflow was stored");
});

test("step add and step edit refuse what is not right, judged on the stored step when the edit leaves its runner out", async () => {
	const remoteId = (await createRemote({ name: "QA-effort refusals", agent: "claude" })).body.remote_workflow.id;
	await sent(remoteId, "step.add", { step_key: "agent", description: "Agent" });
	await sent(remoteId, "step.add", { step_key: "claude", kind: "standalone", description: "Claude", standalone_runner: "claude" });
	const before = (await remote(remoteId)).pending_commands.length;

	assertRefused(await enqueue(remoteId, "step.add", { step_key: "x", kind: "standalone", description: "Cursor", standalone_runner: "cursor", standalone_effort: "high" }), "standalone_effort", /^cursor takes no effort level/, "cursor step");
	assertRefused(await enqueue(remoteId, "step.add", { step_key: "x", description: "Agent", standalone_effort: "high" }), "standalone_effort", /^only a standalone step has this setting/, "effort on an added agent step");
	assertRefused(await enqueue(remoteId, "step.edit", { step_key: "agent", standalone_effort: "high" }), "standalone_effort", /^only a standalone step has this setting/, "effort on a stored agent step");
	assertRefused(await enqueue(remoteId, "step.edit", { step_key: "claude", standalone_effort: "minimal" }), "standalone_effort", /^effort level "minimal" is not a level of claude/, "the stored runner is claude");
	assertRefused(await enqueue(remoteId, "step.edit", { step_key: "claude", standalone_effort: "turbo", standalone_runner: "copilot" }), "standalone_effort", /^unknown effort level "turbo"/, "unknown level");

	assert.equal((await remote(remoteId)).pending_commands.length, before, "nothing was queued");
	const runnerChanged = await enqueue(remoteId, "step.edit", { step_key: "claude", standalone_effort: "minimal", standalone_runner: "copilot" });
	assert.equal(runnerChanged.status, 201, "the same level is right for the runner the edit names");
});

// ---- Read model ---------------------------------------------------------------

test("the workflow detail and list show the recovery effort and the step efforts the hub reports, follow a change, and read null without them", async () => {
	const wf = "wf-effort-plan";
	await ingest("inst-effort-new", [
		ev("workflow.created", wf, { name: "effort plan", agent: "claude", recovery_effort: "high" }, { offsetMs: -3000 }),
		ev(
			"workflow.plan",
			wf,
			{
				name: "effort plan",
				status: "draft",
				recovery_effort: "xhigh",
				steps: [
					{ step_id: "a", kind: "task", order_index: 0, description: "agent", status: "pending", use_subagent: true },
					{ step_id: "b", kind: "standalone", order_index: 1, description: "own", status: "pending", standalone_runner: "claude", standalone_effort: "low" },
					{ step_id: "c", kind: "standalone", order_index: 2, description: "inherits", status: "pending", standalone_effort: null },
					{ step_id: "d", kind: "standalone", order_index: 3, description: "a hub from before efforts", status: "pending" },
				],
			},
			{ offsetMs: -1000 },
		),
	]);
	const detail = await workflow(wf);
	assert.equal(detail.workflow.recoveryEffort, "xhigh", "the snapshot is the present tense");
	assert.equal((await listedWorkflow(wf)).recoveryEffort, "xhigh");
	// An agent step has no effort key at all; a standalone one reads its own, null when inherited or not sent.
	assert.deepEqual(
		detail.steps.map((s) => [s.stepId, "standaloneEffort" in s ? s.standaloneEffort : "absent"]),
		[["a", "absent"], ["b", "low"], ["c", null], ["d", null]],
	);

	// A snapshot without the key defers to the newest event; a later event with a null says the default.
	const wf2 = "wf-effort-events";
	await ingest("inst-effort-new", [ev("workflow.created", wf2, { name: "effort events", agent: "claude", recovery_effort: "high" }, { offsetMs: -3000 })]);
	assert.equal((await listedWorkflow(wf2)).recoveryEffort, "high");
	await ingest("inst-effort-new", [ev("workflow.updated", wf2, { name: "effort events", agent: "claude", recovery_effort: "max" }, { offsetMs: -2000 })]);
	assert.equal((await listedWorkflow(wf2)).recoveryEffort, "max", "a change is followed");
	assert.equal((await workflow(wf2)).workflow.recoveryEffort, "max", "in the detail too");
	await ingest("inst-effort-new", [ev("workflow.updated", wf2, { name: "effort events", agent: "claude", recovery_effort: null }, { offsetMs: -1000 })]);
	assert.equal((await listedWorkflow(wf2)).recoveryEffort, null, "a null says the CLI default");

	// A hub from before efforts sends none of the fields: all of them read null.
	const wf3 = "wf-effort-old-hub";
	await ingest("inst-effort-old", [
		ev("workflow.created", wf3, { name: "old hub", agent: "claude", recovery_model: "sonnet" }, { offsetMs: -2000 }),
		ev("workflow.plan", wf3, { name: "old hub", status: "draft", steps: [{ step_id: "s", kind: "standalone", order_index: 0, description: "s", status: "pending" }] }, { offsetMs: -1000 }),
	]);
	assert.equal((await listedWorkflow(wf3)).recoveryEffort, null);
	assert.equal((await workflow(wf3)).workflow.recoveryEffort, null);
	assert.equal((await workflow(wf3)).steps[0].standaloneEffort, null);
});

// ---- Upgrade ------------------------------------------------------------------

test("a database written by the code of main opens with the new code, keeps its data and reads null efforts", async () => {
	const res = await operator("/api/sync/remote-workflows/wf-old");
	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.equal(res.body.remote_workflow.name, "Written by main");
	assert.equal(res.body.remote_workflow.recovery_model, "sonnet");
	assert.equal(res.body.remote_workflow.recovery_effort, null);
	assert.equal(res.body.steps[0].standalone_model, "opus");
	assert.equal(res.body.steps[0].standalone_effort, null);
	assert.equal(res.body.steps[1].kind, "task");
	assert.equal(res.body.steps[0].standalone_runner, "claude", "the settings of main are read as they were");
});

test("a template a hub reports keeps its standalone efforts in the mirror, and its exports", async () => {
	const own = await registerHub("Effort reporting hub");
	const data = { tags: [], steps: [{ kind: "standalone", description: "From the hub", useSubagent: false, standaloneRunner: "copilot", standaloneModel: null, standalonePermissionMode: null, standaloneSandbox: null, standaloneEffort: "minimal" }] };
	const pushed = await call("/api/sync/events", {
		method: "POST",
		headers: own.headers,
		body: { events: [{ id: randomUUID(), type: "template.upserted", payload: { resource: { id: "hub-effort-tpl", name: "QA-effort hub template", data } } }] },
	});
	assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
	const { resources } = (await operator(`/api/sync/clients/${own.id}/templates`)).body;
	assert.deepEqual(resources.find((r) => r.id === "hub-effort-tpl").data, data);
	const exported = await operator(`/api/sync/clients/${own.id}/templates/export`);
	assert.deepEqual(exported.body.resources.find((r) => r.id === "hub-effort-tpl").data, data);
});

// ---- Code review of the pull request (R1): the cases the review named --------------------

test("a runner change that keeps a level the new agent lacks is refused, and nothing is queued or stored", async () => {
	const remoteId = (await createRemote({ name: "QA-effort runner change", agent: "claude" })).body.remote_workflow.id;
	await sent(remoteId, "step.add", { step_key: "rc1", kind: "standalone", description: "Runner change", standalone_runner: "copilot", standalone_effort: "minimal" });
	const before = await remote(remoteId);
	const queuedBefore = before.pending_commands.length;

	// The stored effort is kept by an edit that omits it, so a copilot level must not reach claude.
	const refused = await enqueue(remoteId, "step.edit", { step_key: "rc1", standalone_runner: "claude" });
	assertRefused(refused, "standalone_effort", /^effort level "minimal" is not a level of claude/, "a runner change that keeps minimal");
	assert.match(refused.body.errors[0].message, /the stored effort is kept unless standalone_effort is sent/);
	const after = await remote(remoteId);
	assert.equal(after.pending_commands.length, queuedBefore, "nothing was queued");
	const step = after.steps.find((s) => s.step_key === "rc1");
	assert.deepEqual([step.standalone_runner, step.standalone_effort], ["copilot", "minimal"], "the stored step is unchanged");

	// The same change with the level for the new agent, or with null, is accepted.
	await sent(remoteId, "step.edit", { step_key: "rc1", standalone_runner: "claude", standalone_effort: "high" });
	const changed = (await remote(remoteId)).steps.find((s) => s.step_key === "rc1");
	assert.deepEqual([changed.standalone_runner, changed.standalone_effort], ["claude", "high"]);
	await sent(remoteId, "step.edit", { step_key: "rc1", standalone_runner: "copilot", standalone_effort: null });
});

test("a step key with spaces is judged on the step it names", async () => {
	const remoteId = (await createRemote({ name: "QA-effort padded key", agent: "claude" })).body.remote_workflow.id;
	await sent(remoteId, "step.add", { step_key: "pad1", kind: "standalone", description: "Padded", standalone_runner: "claude", standalone_effort: "high" });
	assertRefused(
		await enqueue(remoteId, "step.edit", { step_key: " pad1 ", standalone_effort: "minimal" }),
		"standalone_effort",
		/^effort level "minimal" is not a level of claude/,
		"a padded step key",
	);
	const step = (await remote(remoteId)).steps.find((s) => s.step_key === "pad1");
	assert.equal(step.standalone_effort, "high", "the stored step is unchanged");
});

test("a template a client pushes is checked for its efforts, and a refused one is neither queued nor stored", async () => {
	const pushed = (id, steps) => operator(`/api/sync/clients/${encodeURIComponent(hub.id)}/templates`, {
		method: "POST",
		body: { resource: { id, name: `QA-effort pushed ${id}`, data: { tags: [], steps } } },
	});
	const cursor = await pushed("qa-push-cursor", [{ kind: "standalone", description: "x", standaloneRunner: "cursor", standaloneEffort: "high" }]);
	assert.equal(cursor.status, 400, JSON.stringify(cursor.body));
	assert.equal(cursor.body.errors[0].field, "data.steps.0.standaloneEffort");
	assert.match(cursor.body.errors[0].message, /cursor takes no effort level/);

	const agent = await pushed("qa-push-agent", [{ description: "x", standaloneEffort: "high" }]);
	assert.equal(agent.status, 400, JSON.stringify(agent.body));
	assert.match(agent.body.errors[0].message, /only a standalone step has this setting/);

	const good = await pushed("qa-push-good", [{ kind: "standalone", description: "x", standaloneRunner: "claude", standaloneEffort: "high" }]);
	assert.equal(good.status, 201, JSON.stringify(good.body));
	assert.equal(good.body.command.payload.resource.data.steps[0].standaloneEffort, "high", "the valid level is queued as sent");

	const listed = (await operator(`/api/sync/clients/${encodeURIComponent(hub.id)}/templates`)).body.resources.map((r) => r.id);
	assert.ok(!listed.includes("qa-push-cursor") && !listed.includes("qa-push-agent"), "a refused template is not stored");
	assert.ok(listed.includes("qa-push-good"));
});

test("a bundle of templates a client pushes is refused as a whole when one of them has a level it cannot take", async () => {
	const res = await operator(`/api/sync/clients/${encodeURIComponent(hub.id)}/templates/import`, {
		method: "POST",
		body: {
			domain: "templates",
			resources: [
				{ id: "qa-bundle-ok", name: "QA-effort bundle ok", data: { steps: [{ kind: "standalone", description: "ok", standaloneRunner: "claude", standaloneEffort: "high" }] } },
				{ id: "qa-bundle-bad", name: "QA-effort bundle bad", data: { steps: [{ kind: "standalone", description: "bad", standaloneRunner: "claude", standaloneEffort: "minimal" }] } },
			],
		},
	});
	assert.equal(res.status, 400, JSON.stringify(res.body));
	assert.equal(res.body.errors[0].field, "resources.1.data.steps.0.standaloneEffort");
	assert.match(res.body.errors[0].message, /effort level "minimal" is not a level of claude/);
	const listed = (await operator(`/api/sync/clients/${encodeURIComponent(hub.id)}/templates`)).body.resources.map((r) => r.id);
	assert.ok(!listed.includes("qa-bundle-ok") && !listed.includes("qa-bundle-bad"), "nothing of the bundle is stored");
});
