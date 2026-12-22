/**
 * The harness and the effective threshold of a quota wait on the read side (milestone 6, contract row K3):
 * a wait from the hub's `workflow.quota_wait` event and from a plan's `quota_wait` carries its `harness`
 * (claude, codex or copilot) and its `effectiveThreshold`, read from the payload's `harness` and
 * `effective_threshold`. A hub that predates the fields sends neither: both read as null (unknown), never
 * guessed, and the existing runner and threshold still show. A wait stored before this milestone loads
 * unchanged. Fixtures only, no network, no real account.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-wait-harness-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_SECRETS_KEY = "ef".repeat(32);
delete process.env.TARGET_SECRETS_KEY_PREVIOUS;

const db = await import("../db.mjs");

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const ADA = { id: "dev-k3-ada", ownerUserId: "owner-k3-ada" };
const INSTANCE = "inst-k3";

/** The one blocking window each harness reports in these fixtures (the kinds the hub names). */
const WINDOW = {
	claude: { kind: "five_hour", scope: "account", used_percent: 95, resets_at: "2026-12-22T17:00:00.000Z" },
	codex: { kind: "weekly", scope: "account", used_percent: 93, resets_at: "2026-12-29T00:00:00.000Z" },
	copilot: { kind: "premium_requests", scope: "account", used_percent: 96, resets_at: "2027-01-01T00:00:00.000Z" },
};

/**
 * A hub payload (S1 `workflow.quota_wait`, or S2 a plan's `quota_wait`) of `harness`, as the hub sends it.
 * `k3` (default true) adds the K3 fields the way the hub sends them: `harness`, and `effective_threshold`
 * equal to `threshold_percent`. `k3: false` is the shape of a hub that predates them. Overrides replace fields.
 */
const waitOf = (harness, { k3 = true, threshold = 90, ...over } = {}) => ({
	state: "waiting",
	outcome: null,
	runner: harness,
	model: `${harness}-fixture-model`,
	step_id: `step-${harness}`,
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: `${WINDOW[harness].kind} ${WINDOW[harness].used_percent}% used`,
	threshold_percent: threshold,
	blocking_windows: [WINDOW[harness]],
	since: at(60),
	next_check_at: at(-120),
	last_check_at: at(60),
	checks: 1,
	paused_by_operator: false,
	...(k3 ? { harness, effective_threshold: threshold } : {}),
	...over,
});

/** The same wait in the S6 camelCase shape (with K3's two fields), with overrides. */
const viewOf = (harness, { threshold = 90, checks = 1, ...over } = {}) => ({
	runner: harness,
	model: `${harness}-fixture-model`,
	stepId: `step-${harness}`,
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: `${WINDOW[harness].kind} ${WINDOW[harness].used_percent}% used`,
	thresholdPercent: threshold,
	harness,
	effectiveThreshold: threshold,
	blockingWindows: [{ kind: WINDOW[harness].kind, scope: "account", usedPercent: WINDOW[harness].used_percent, resetsAt: WINDOW[harness].resets_at }],
	since: at(60),
	nextCheckAt: at(-120),
	lastCheckAt: at(60),
	checks,
	pausedByOperator: false,
	...over,
});

/** A `workflow.plan` snapshot (S2). The `quota_wait` key is present unless `quota` is undefined. */
const plan = (name, status, quota) => ({
	name,
	status,
	status_manual: false,
	recovery_model: null,
	steps: [],
	...(quota === undefined ? {} : { quota_wait: quota }),
});

let sequence = 0;
/** Stores one event through the ingest path, received `secondsAgo` before NOW. */
function store(kind, data, { secondsAgo = 0, device = ADA, workflowId = null, id = `k3-${++sequence}` } = {}) {
	const event = { id, kind, workflow_id: workflowId, created_at: at(secondsAgo), data };
	const outcome = db.insertEvent(device?.id ?? INSTANCE, "0.3.0", event, at(secondsAgo), device);
	assert.equal(outcome, "inserted", kind);
}

/** The workflow row of `workflowId` in `ownerUserId`'s list, or undefined. */
function rowOf(workflowId, ownerUserId) {
	return db.listWorkflows({ ownerUserId }).workflows.find((w) => w.workflowId === workflowId);
}

/** A sync client of `ownerUserId`, with one remote workflow linked to the hub workflow `localId`. */
function remoteOf(clientId, ownerUserId, remoteId, localId) {
	db.upsertClient({ id: clientId, name: clientId, tokenHash: `hash-${clientId}`, ownerUserId });
	db.createRemoteWorkflow({ id: remoteId, clientId, name: remoteId, sandbox: "docker" });
	if (localId) db.updateRemoteWorkflowLocalId({ remoteId, clientId, localId });
	return db.getRemoteWorkflowById(remoteId);
}

before(() => {
	db.open(process.env.TARGET_SERVER_DB);
});

after(() => {
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("a wait of each harness carries its own harness and effective threshold from the event", () => {
	for (const harness of ["claude", "codex", "copilot"]) {
		const W = `wf-k3-event-${harness}`;
		store("workflow.status_changed", { from: "running", to: "quota_wait" }, { workflowId: W, secondsAgo: 40 });
		store("workflow.quota_wait", waitOf(harness), { workflowId: W, secondsAgo: 30 });

		const row = rowOf(W, ADA.ownerUserId);
		assert.equal(row.status, "quota_wait", harness);
		assert.equal(row.quotaWait.harness, harness, "the harness the hub sent");
		assert.equal(row.quotaWait.effectiveThreshold, 90, "the effective threshold the hub sent (the default 90)");
		assert.equal(row.quotaWait.thresholdPercent, 90, "the threshold the hub sent is unchanged");
		assert.deepEqual(row.quotaWait, viewOf(harness));
		assert.deepEqual(db.workflowDetail(W, { ownerUserId: ADA.ownerUserId }).workflow.quotaWait, viewOf(harness));
	}
});

test("a plan snapshot carries the harness and effective threshold; the newer of the event and the plan supplies both", () => {
	const planOnly = "wf-k3-plan-only";
	store("workflow.plan", plan("K3 plan", "quota_wait", waitOf("codex", { threshold: 85 })), { workflowId: planOnly, secondsAgo: 30 });
	assert.deepEqual(rowOf(planOnly, ADA.ownerUserId).quotaWait, viewOf("codex", { threshold: 85 }));
	assert.deepEqual(db.workflowDetail(planOnly, { ownerUserId: ADA.ownerUserId }).workflow.quotaWait, viewOf("codex", { threshold: 85 }));

	const planWins = "wf-k3-plan-newer";
	store("workflow.quota_wait", waitOf("claude", { threshold: 90 }), { workflowId: planWins, secondsAgo: 40 });
	store("workflow.plan", plan("Plan newer", "quota_wait", waitOf("copilot", { threshold: 80, checks: 5 })), { workflowId: planWins, secondsAgo: 10 });
	assert.deepEqual(rowOf(planWins, ADA.ownerUserId).quotaWait, viewOf("copilot", { threshold: 80, checks: 5 }));

	const eventWins = "wf-k3-event-newer";
	store("workflow.plan", plan("Plan older", "quota_wait", waitOf("codex", { threshold: 85 })), { workflowId: eventWins, secondsAgo: 40 });
	store("workflow.quota_wait", waitOf("claude", { threshold: 90, checks: 2 }), { workflowId: eventWins, secondsAgo: 10 });
	assert.deepEqual(rowOf(eventWins, ADA.ownerUserId).quotaWait, viewOf("claude", { threshold: 90, checks: 2 }));

	const cleared = "wf-k3-cleared";
	store("workflow.plan", plan("Cleared", "quota_wait", waitOf("copilot")), { workflowId: cleared, secondsAgo: 40 });
	store("workflow.quota_wait", { ...waitOf("copilot"), state: "cleared", outcome: "resumed" }, { workflowId: cleared, secondsAgo: 10 });
	assert.equal(rowOf(cleared, ADA.ownerUserId).quotaWait, null, "a cleared wait has no harness to show");
});

test("the names read are the K3 payload names; an unnamed harness or a non-number threshold is unknown, not passed through", () => {
	assert.equal(db.quotaWaitView(waitOf("claude", { threshold: 85 })).effectiveThreshold, 85);
	assert.equal(db.quotaWaitView(waitOf("claude", { threshold: 1 })).effectiveThreshold, 1, "the lower bound of the threshold");
	assert.equal(db.quotaWaitView(waitOf("claude", { threshold: 100 })).effectiveThreshold, 100, "the upper bound of the threshold");

	// The hub sends effective_threshold; effectiveThreshold (the same value) is read when the snake one is missing.
	const camelOnly = { ...waitOf("claude", { threshold: 85 }), effective_threshold: undefined, effectiveThreshold: 85 };
	assert.equal(db.quotaWaitView(camelOnly).effectiveThreshold, 85);
	assert.equal(db.quotaWaitView({ ...waitOf("claude"), effective_threshold: 85, effectiveThreshold: 70 }).effectiveThreshold, 85, "the snake_case name is read first");

	// Only the three harnesses are known: anything else, in any case, reads as unknown.
	for (const harness of ["cursor", "Claude", "COPILOT", "", 1, null]) {
		assert.equal(db.quotaWaitView(waitOf("claude", { harness })).harness, null, `harness ${JSON.stringify(harness)} is unknown`);
	}
	// A threshold that is not a number is unknown too, and never read from threshold_percent.
	assert.equal(db.quotaWaitView(waitOf("claude", { effective_threshold: "85" })).effectiveThreshold, null);
	assert.equal(db.quotaWaitView(waitOf("claude", { effective_threshold: "85" })).thresholdPercent, 90);
});

test("an older hub's wait is read without a crash: harness and effective threshold are unknown, the runner and threshold still show", () => {
	const W = "wf-k3-old-hub";
	store("workflow.status_changed", { from: "running", to: "quota_wait" }, { workflowId: W, secondsAgo: 40 });
	store("workflow.quota_wait", waitOf("claude", { k3: false }), { workflowId: W, secondsAgo: 30 });

	const row = rowOf(W, ADA.ownerUserId);
	assert.equal(row.status, "quota_wait", "the workflow still reads as waiting");
	assert.equal(row.quotaWait.harness, null, "the harness is unknown");
	assert.equal(row.quotaWait.effectiveThreshold, null, "the effective threshold is unknown, not guessed from the threshold");
	assert.equal(row.quotaWait.thresholdPercent, 90, "the threshold the hub sent still shows");
	assert.equal(row.quotaWait.runner, "claude", "the runner still shows");
	assert.deepEqual(row.quotaWait, viewOf("claude", { harness: null, effectiveThreshold: null }));
	assert.deepEqual(db.workflowDetail(W, { ownerUserId: ADA.ownerUserId }).workflow.quotaWait, row.quotaWait);

	const P = "wf-k3-old-plan";
	store("workflow.plan", plan("Old hub plan", "quota_wait", waitOf("codex", { k3: false, threshold: 85 })), { workflowId: P, secondsAgo: 30 });
	assert.deepEqual(rowOf(P, ADA.ownerUserId).quotaWait, viewOf("codex", { threshold: 85, harness: null, effectiveThreshold: null }));
});

test("a payload with only one of the two K3 fields reads that field and leaves the other unknown", () => {
	const harnessOnly = waitOf("codex", { k3: false, harness: "codex" });
	const onlyHarness = db.quotaWaitView(harnessOnly);
	assert.equal(onlyHarness.harness, "codex");
	assert.equal(onlyHarness.effectiveThreshold, null, "not guessed from threshold_percent");

	const thresholdOnly = db.quotaWaitView(waitOf("codex", { k3: false, effective_threshold: 85 }));
	assert.equal(thresholdOnly.harness, null, "not guessed from the runner");
	assert.equal(thresholdOnly.effectiveThreshold, 85);
});

test("a wait stored before this milestone loads unchanged: every field is as it was, and the two K3 fields are unknown", () => {
	const W = "wf-k3-stored-old";
	store("workflow.created", { name: "Stored before" }, { workflowId: W, secondsAgo: 600 });
	store("workflow.status_changed", { from: "running", to: "quota_wait" }, { workflowId: W, secondsAgo: 310 });
	store("workflow.quota_wait", waitOf("claude", { k3: false, checks: 3, last_check_at: at(30) }), { workflowId: W, secondsAgo: 300 });

	const row = rowOf(W, ADA.ownerUserId);
	const { harness, effectiveThreshold, ...pre } = row.quotaWait;
	assert.deepEqual(pre, {
		runner: "claude",
		model: "claude-fixture-model",
		stepId: "step-claude",
		operation: { kind: "agent", phase: "exec", manual: false, branch: null },
		reason: "five_hour 95% used",
		thresholdPercent: 90,
		blockingWindows: [{ kind: "five_hour", scope: "account", usedPercent: 95, resetsAt: "2026-12-22T17:00:00.000Z" }],
		since: at(60),
		nextCheckAt: at(-120),
		lastCheckAt: at(30),
		checks: 3,
		pausedByOperator: false,
	});
	assert.equal(harness, null);
	assert.equal(effectiveThreshold, null);
	assert.equal(row.status, "quota_wait");

	// Clearing it still clears it.
	store("workflow.quota_wait", { ...waitOf("claude", { k3: false }), state: "cleared", outcome: "resumed" }, { workflowId: W, secondsAgo: 10 });
	assert.equal(rowOf(W, ADA.ownerUserId).quotaWait, null);
});

test("a remote workflow's wait carries its harness and effective threshold, and an older hub's reads them as unknown", () => {
	store("workflow.quota_wait", waitOf("copilot", { threshold: 88 }), { device: ADA, workflowId: "wf-k3-remote", secondsAgo: 40 });
	const rem = remoteOf("cli-k3", ADA.ownerUserId, "rw-k3", "wf-k3-remote");
	const view = db.remoteQuotaWaits([rem]).get("rw-k3");
	assert.equal(view.harness, "copilot");
	assert.equal(view.effectiveThreshold, 88);
	assert.equal(view.thresholdPercent, 88);

	store("workflow.quota_wait", waitOf("codex", { k3: false }), { device: ADA, workflowId: "wf-k3-remote-old", secondsAgo: 40 });
	const oldRem = remoteOf("cli-k3-old", ADA.ownerUserId, "rw-k3-old", "wf-k3-remote-old");
	const oldView = db.remoteQuotaWaits([oldRem]).get("rw-k3-old");
	assert.equal(oldView.harness, null);
	assert.equal(oldView.effectiveThreshold, null);
	assert.equal(oldView.runner, "codex");
});
