/**
 * Deterministic event history for the dashboard read queries.
 *
 * test/dashboard-queries.test.mjs compares the read functions against goldens
 * recorded from this fixture. Every timestamp is fixed and nothing reads the
 * clock, so two builds produce the same rows. Writes go through the same
 * `upsertInstance` / `insertEvent` / `bumpInstanceCount` calls the ingest route
 * uses. The module has no top-level side effects: callers pass in the `db`
 * module after they have pointed TARGET_SERVER_DB at a scratch file.
 *
 * What it covers, on purpose:
 *  - 3 instances over 2 owners (Ada's two machines, Bo's desk);
 *  - 8 workflows, some with a name, a plan history and lifecycle events, some
 *    without a `workflow.created` at all;
 *  - plan snapshots: several per workflow; wf-02 ends with a payload that is not
 *    a plan (a JSON string, the only kind of bad payload ingest can store), and
 *    wf-03 ends with a plan that has no `steps` array;
 *  - agent / sandbox / image / recovery_model that change over time (the newest
 *    `workflow.created` / `workflow.updated` wins);
 *  - a step that failed and then passed, and one that is still failed;
 *  - `workflow.status_changed`, `step.judged`, `step.recovery`, step notes;
 *  - usage snapshots, sessions updated in place, and standalone ones (with an
 *    agent) that must not count for the workflow;
 *  - heartbeats (no workflow), which dominate the row count in production.
 */

export const OWNER_ADA = "owner-ada";
export const OWNER_BO = "owner-bo";

export const INSTANCE = Object.freeze({
	laptop: "inst-ada-laptop",
	ci: "inst-ada-ci",
	desk: "inst-bo-desk",
});

export const WORKFLOW = Object.freeze({
	api: "wf-01-api",
	nightly: "wf-02-nightly",
	docs: "wf-03-docs",
	lint: "wf-04-lint",
	noname: "wf-05-noname",
	review: "wf-06-review",
	deploy: "wf-07-deploy",
	planOnly: "wf-08-plan-only",
});

export const WORKFLOW_IDS = Object.freeze(Object.values(WORKFLOW));

/** Minutes after 2026-01-05T09:00Z; the fixture's clock. */
const BASE_MS = Date.UTC(2026, 0, 5, 9, 0, 0);
const at = (minute) => new Date(BASE_MS + minute * 60_000).toISOString();

const INSTANCES = [
	{ instance_id: INSTANCE.laptop, version: "0.9.0", user: { display_name: "Ada" }, owner: OWNER_ADA, device: "dev-ada-laptop" },
	{ instance_id: INSTANCE.ci, version: "0.9.1", user: { display_name: "Ada" }, owner: OWNER_ADA, device: "dev-ada-ci" },
	{ instance_id: INSTANCE.desk, version: "0.9.1", user: { display_name: "Bo" }, owner: OWNER_BO, device: "dev-bo-desk" },
];

const L = INSTANCE.laptop;
const C = INSTANCE.ci;
const D = INSTANCE.desk;

/** A plan snapshot's step (a `context` step is part of every real plan and is filtered out). */
const step = (id, index, description, status) => ({ step_id: id, order_index: index, kind: "command", description, status });
const plan = (name, status, steps) => ({
	name,
	status,
	steps: [{ step_id: "ctx", order_index: -1, kind: "context", description: "Context", status: "done" }, ...steps],
});
const usage = (input, output, model, extra = {}) => ({ input_tokens: input, output_tokens: output, model, ...extra });

/** Every event, in the order the hub would have sent them. [instance, minute, kind, workflow, data, sessionId?] */
const SCRIPT = [
	// --- wf-01 api (Ada, laptop): full lifecycle, a retried step, standalone usage ---
	[L, 0, "workflow.created", WORKFLOW.api, { name: "Build API", agent: "claude-code", sandbox: "docker", image: "node:24-bookworm" }],
	[L, 10, "workflow.plan", WORKFLOW.api, plan("Build API", "draft", [step("s1", 0, "Install", "pending"), step("s2", 1, "Test", "pending"), step("s3", 2, "Ship", "pending")])],
	[L, 15, "step.added", WORKFLOW.api, { step_id: "s1", order_index: 0, description: "Install" }],
	[L, 16, "step.added", WORKFLOW.api, { step_id: "s2", order_index: 1, description: "Test" }],
	[L, 17, "step.added", WORKFLOW.api, { step_id: "s3", order_index: 2, description: "Ship" }],
	[L, 20, "step.started", WORKFLOW.api, { step_id: "s1", order_index: 0 }],
	[L, 25, "step.failed", WORKFLOW.api, { step_id: "s1", order_index: 0, error: "npm ERR! code 1" }],
	[L, 30, "step.started", WORKFLOW.api, { step_id: "s1", order_index: 0 }],
	[L, 40, "step.done", WORKFLOW.api, { step_id: "s1", order_index: 0 }],
	[L, 42, "step.judged", WORKFLOW.api, { step_id: "s1", order_index: 0, verdict: "pass", reason: "installed" }],
	[L, 45, "step.started", WORKFLOW.api, { step_id: "s2", order_index: 1 }],
	[L, 60, "step.done", WORKFLOW.api, { step_id: "s2", order_index: 1 }],
	[L, 65, "step.started", WORKFLOW.api, { step_id: "s3", order_index: 2 }],
	[L, 66, "workflow.status_changed", WORKFLOW.api, { from: "draft", to: "running" }],
	[L, 90, "workflow.plan", WORKFLOW.api, plan("Build API", "running", [step("s1", 0, "Install", "done"), step("s2", 1, "Test", "done"), step("s3", 2, "Ship", "running")])],
	[L, 95, "usage.snapshot", WORKFLOW.api, usage(1000, 200, "claude-sonnet-5-5"), "sess-api-1"],
	[L, 120, "workflow.updated", WORKFLOW.api, { name: "Build API v2", agent: "claude-code", sandbox: "docker", image: "node:24-bookworm", recovery_model: "claude-opus-5-5" }],
	[L, 125, "usage.snapshot", WORKFLOW.api, usage(2000, 500, "claude-sonnet-5-5"), "sess-api-1"],
	[L, 130, "usage.snapshot", WORKFLOW.api, { agent: "codex", standalone: true, ...usage(300, 50, "gpt-x") }, "sess-api-sa"],
	[L, 131, "conversation.snapshot", WORKFLOW.api, { standalone: true, agent: "codex", turns: 3, mode: "plan" }, "sess-api-sa"],
	[L, 150, "workflow.plan", WORKFLOW.api, plan("Build API v2", "completed", [step("s1", 0, "Install", "done"), step("s2", 1, "Test", "done"), step("s3", 2, "Ship", "done")])],
	[L, 151, "workflow.status_changed", WORKFLOW.api, { from: "running", to: "completed" }],
	[L, 0, "heartbeat", null, {}],
	[L, 90, "heartbeat", null, {}],
	[L, 180, "heartbeat", null, {}],

	// --- wf-05 noname (Ada, laptop): no workflow.created, agent only from usage ---
	[L, 180, "step.added", WORKFLOW.noname, { step_id: "n1", order_index: 0, description: "Lint" }],
	[L, 181, "step.started", WORKFLOW.noname, { step_id: "n1", order_index: 0 }],
	[L, 185, "step.done", WORKFLOW.noname, { step_id: "n1", order_index: 0 }],
	[L, 186, "step.added", WORKFLOW.noname, { step_id: "n2", order_index: 1, description: "Publish" }],
	[L, 190, "usage.snapshot", WORKFLOW.noname, usage(700, 80, "claude-sonnet-5-5", { agent: "claude-code" }), "sess-noname"],

	// --- wf-02 nightly (Ada, CI): newest plan snapshot is not valid JSON ---
	[C, 0, "workflow.created", WORKFLOW.nightly, { name: "Nightly", agent: "free-code", sandbox: "host" }],
	[C, 5, "workflow.plan", WORKFLOW.nightly, plan("Nightly", "draft", [step("a", 0, "Build", "pending"), step("b", 1, "Report", "pending")])],
	[C, 30, "step.added", WORKFLOW.nightly, { step_id: "a", order_index: 0, description: "Build" }],
	[C, 31, "step.added", WORKFLOW.nightly, { step_id: "b", order_index: 1, description: "Report" }],
	[C, 40, "step.started", WORKFLOW.nightly, { step_id: "a", order_index: 0 }],
	[C, 50, "step.done", WORKFLOW.nightly, { step_id: "a", order_index: 0 }],
	[C, 55, "step.started", WORKFLOW.nightly, { step_id: "b", order_index: 1 }],
	[C, 60, "workflow.plan", WORKFLOW.nightly, plan("Nightly", "running", [step("a", 0, "Build", "done"), step("b", 1, "Report", "running")])],
	[C, 120, "workflow.plan", WORKFLOW.nightly, "snapshot body lost in transit"],
	[C, 10, "heartbeat", null, {}],
	[C, 70, "heartbeat", null, {}],
	[C, 140, "heartbeat", null, {}],

	// --- wf-07 deploy (Ada, CI): only a standalone usage snapshot and a note ---
	[C, 150, "usage.snapshot", WORKFLOW.deploy, { agent: "codex", standalone: true, ...usage(900, 120, "gpt-x") }, "sess-deploy-sa"],
	[C, 151, "step.note.added", WORKFLOW.deploy, { step_id: "d-s1", note_id: "note-1", content: "Check the rollout", theme: "warning", source: "agent" }],

	// --- wf-03 docs (Bo, desk): newest plan snapshot has no steps array ---
	[D, 0, "workflow.created", WORKFLOW.docs, { name: "Docs", agent: "claude-code", sandbox: "docker", image: "node:22-bookworm" }],
	[D, 5, "workflow.plan", WORKFLOW.docs, plan("Docs", "draft", [step("d1", 0, "Write", "pending"), step("d2", 1, "Review", "pending"), step("d3", 2, "Publish", "pending")])],
	[D, 10, "step.added", WORKFLOW.docs, { step_id: "d1", order_index: 0, description: "Write" }],
	[D, 20, "step.started", WORKFLOW.docs, { step_id: "d1", order_index: 0 }],
	[D, 35, "step.done", WORKFLOW.docs, { step_id: "d1", order_index: 0 }],
	[D, 40, "step.started", WORKFLOW.docs, { step_id: "d2", order_index: 1 }],
	[D, 50, "step.done", WORKFLOW.docs, { step_id: "d2", order_index: 1 }],
	[D, 60, "workflow.plan", WORKFLOW.docs, plan("Docs", "running", [step("d1", 0, "Write", "done"), step("d2", 1, "Review", "done"), step("d3", 2, "Publish", "pending")])],
	[D, 120, "workflow.plan", WORKFLOW.docs, { name: "Docs", status: "completed" }],
	[D, 125, "workflow.status_changed", WORKFLOW.docs, { to: "completed" }],

	// --- wf-04 lint (Bo, desk): a step that failed and stayed failed ---
	[D, 60, "workflow.created", WORKFLOW.lint, { name: "Lint", agent: "codex", sandbox: "docker", image: "node:24" }],
	[D, 61, "step.added", WORKFLOW.lint, { step_id: "l1", order_index: 0, description: "Lint" }],
	[D, 62, "step.added", WORKFLOW.lint, { step_id: "l2", order_index: 1, description: "Test" }],
	[D, 65, "step.started", WORKFLOW.lint, { step_id: "l1", order_index: 0 }],
	[D, 70, "step.failed", WORKFLOW.lint, { step_id: "l1", order_index: 0, error: "2 errors" }],
	[D, 72, "workflow.status_changed", WORKFLOW.lint, { to: "failed" }],
	[D, 73, "workflow.plan", WORKFLOW.lint, plan("Lint", "failed", [step("l1", 0, "Lint", "failed"), step("l2", 1, "Test", "pending")])],
	[D, 75, "usage.snapshot", WORKFLOW.lint, usage(4000, 900, "gpt-x", { agent: "codex" }), "sess-lint"],

	// --- wf-06 review (Bo, desk): agent/recovery_model change over time, a recovery trace ---
	[D, 200, "workflow.created", WORKFLOW.review, { name: "Review", agent: "claude-code", sandbox: "docker", image: "node:24", recovery_model: "claude-sonnet-5-5" }],
	[D, 201, "step.added", WORKFLOW.review, { step_id: "r1", order_index: 0, description: "Review" }],
	[D, 205, "step.started", WORKFLOW.review, { step_id: "r1", order_index: 0 }],
	[D, 210, "step.recovery", WORKFLOW.review, { step_id: "r1", order_index: 0, changes: "step 1 model: claude-sonnet-5-5 -> claude-opus-5-5", reason: "judge rejected" }],
	[D, 215, "step.done", WORKFLOW.review, { step_id: "r1", order_index: 0 }],
	[D, 220, "workflow.updated", WORKFLOW.review, { name: "Review (renamed)", agent: "claude-code", sandbox: "docker", image: "node:24", recovery_model: null }],
	[D, 230, "step.note.added", WORKFLOW.review, { step_id: "r1", note_id: "note-r1", content: "Check the diff", theme: "neutral", source: "operator" }],

	// --- wf-08 plan-only (Bo, desk): a plan snapshot and a created event, nothing else ---
	[D, 300, "workflow.created", WORKFLOW.planOnly, { name: "Plan only", sandbox: "docker" }],
	[D, 301, "workflow.plan", WORKFLOW.planOnly, plan("Plan only", "draft", [step("p1", 0, "Prepare", "pending"), step("p2", 1, "Run", "pending")])],

	[D, 20, "heartbeat", null, {}],
	[D, 80, "heartbeat", null, {}],
	[D, 200, "heartbeat", null, {}],
];

/**
 * Stores an event the way the pre-retention build did: one row, no prune of older
 * workflow.plan snapshots. The goldens were recorded from that history, so the fixture
 * keeps writing it; the retention rules are covered by test/retention.test.mjs.
 */
function storeAsRecorded(db, instanceId, version, event, nowIso, device) {
	const info = db
		.open()
		.prepare(
			`INSERT OR IGNORE INTO events (id, instance_id, kind, workflow_id, session_id, version, created_at, received_at, data, device_id, owner_user_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			event.id,
			instanceId,
			event.kind,
			event.workflow_id ?? null,
			event.session_id ?? null,
			version ?? null,
			event.created_at ?? null,
			nowIso,
			JSON.stringify(event.data ?? {}),
			device?.id ?? null,
			device?.ownerUserId ?? null,
		);
	if (info.changes !== 1) throw new Error(`fixture event ${event.id} was not stored`);
}

/**
 * Write the whole fixture into `db` (the module; its default org must already
 * point at a scratch file). Returns the number of events written.
 */
export function buildFixture(db) {
	const instanceVersion = new Map();
	for (const inst of INSTANCES) {
		const device = { id: inst.device, ownerUserId: inst.owner };
		db.upsertInstance({ instance_id: inst.instance_id, version: inst.version, user: inst.user }, at(0), device);
		instanceVersion.set(inst.instance_id, { version: inst.version, device });
	}
	const counts = new Map();
	let n = 0;
	for (const [instanceId, minute, kind, workflowId, data, sessionId = null] of SCRIPT) {
		n += 1;
		const { version, device } = instanceVersion.get(instanceId);
		const event = {
			id: `ev-${String(n).padStart(4, "0")}`,
			kind,
			workflow_id: workflowId ?? undefined,
			session_id: sessionId ?? undefined,
			created_at: at(minute),
			data,
		};
		storeAsRecorded(db, instanceId, version, event, at(minute), device);
		counts.set(instanceId, (counts.get(instanceId) ?? 0) + 1);
	}
	for (const [instanceId, count] of counts) db.bumpInstanceCount(instanceId, count);
	return n;
}

/**
 * The query matrix recorded as goldens and asserted by the test: the same
 * functions, with the same filters and pages the dashboard sends. JSON
 * round-tripped so `undefined` fields compare like the wire does.
 */
export function runCases(db) {
	const norm = (value) => JSON.parse(JSON.stringify(value));
	const stats = {
		unfiltered: {},
		dateRange: { from: at(60), to: at(130) },
		agentClaudeCode: { agent: "claude-code" },
		agentCodex: { agent: "codex" },
		sandboxHost: { sandbox: "host" },
		userBo: { user: "Bo" },
		instanceCi: { instanceId: INSTANCE.ci },
		kindFailed: { kind: "step.failed" },
		workflowApi: { workflowId: WORKFLOW.api },
		ownerAda: { ownerUserId: OWNER_ADA },
		ownerBoCodex: { ownerUserId: OWNER_BO, agent: "codex" },
	};
	const workflows = {
		page0: { limit: 2, offset: 0 },
		page1: { limit: 2, offset: 2 },
		page2: { limit: 2, offset: 4 },
		page3: { limit: 2, offset: 6 },
		unpaged: {},
		agentClaudeCode: { agent: "claude-code", limit: 2, offset: 0 },
		userAda: { user: "Ada", limit: 2, offset: 0 },
		sandboxDocker: { sandbox: "docker", limit: 2, offset: 2 },
		dateRange: { from: at(60), to: at(200), limit: 3, offset: 0 },
		ownerBo: { ownerUserId: OWNER_BO, limit: 2, offset: 0 },
		ownerAda: { ownerUserId: OWNER_ADA, limit: 25, offset: 0 },
	};
	const names = {
		unfiltered: {},
		ownerAda: { ownerUserId: OWNER_ADA },
		agentCodex: { agent: "codex" },
		userBo: { user: "Bo" },
	};
	const detail = {};
	for (const id of WORKFLOW_IDS) detail[id] = { ownerNull: db.workflowDetail(id) };
	detail[`${WORKFLOW.docs}:owner-bo`] = db.workflowDetail(WORKFLOW.docs, { ownerUserId: OWNER_BO });
	detail[`${WORKFLOW.api}:owner-bo`] = db.workflowDetail(WORKFLOW.api, { ownerUserId: OWNER_BO });
	const events = {
		recent100: { limit: 100 },
		apiLimit20: { limit: 20, workflowId: WORKFLOW.api },
		usageLimit50: { limit: 50, kind: "usage.snapshot" },
		ownerBoLimit30: { limit: 30, ownerUserId: OWNER_BO },
		agentClaudeCode: { limit: 50, agent: "claude-code" },
		dateRange: { limit: 100, from: at(120), to: at(200) },
	};
	return norm({
		stats: Object.fromEntries(Object.entries(stats).map(([k, f]) => [k, db.stats(f)])),
		workflows: Object.fromEntries(
			Object.entries(workflows).map(([k, f]) => [k, db.listWorkflows(f)]),
		),
		names: Object.fromEntries(Object.entries(names).map(([k, f]) => [k, db.listWorkflowNames(f)])),
		detail,
		events: Object.fromEntries(Object.entries(events).map(([k, f]) => [k, db.recentEvents(f)])),
	});
}
