/**
 * Failure recovery in the dashboard, without a browser: the pure rules
 * (ui/src/lib/recovery.ts, workflowStatus.ts, eventSummary.ts, canvasLayout.ts)
 * and, read from the sources, the wiring of the components that show and edit
 * the data (marker, details, recovery model, `recovering` badge, the
 * "Recover on failure" / "Max recoveries" fields in both step editors).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { layoutWorkflow, focusNodeId } from "../ui/src/lib/canvasLayout.ts";
import { recoverySummary, summarizeEvent } from "../ui/src/lib/eventSummary.ts";
import {
	isRecoveryNote,
	parseMaxRecoveries,
	recoveringStepId,
	recoveryDetails,
	recoveryMarkerLabel,
	recoveryModelLabel,
} from "../ui/src/lib/recovery.ts";
import { ACTIVE_WORKFLOW_STATUSES, isActiveWorkflowStatus, isWorkingWorkflowStatus } from "../ui/src/lib/workflowStatus.ts";
import { badgeClass, kindLabel } from "../ui/src/api/kinds.ts";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

// ---- Pure rules ---------------------------------------------------------------

test("the recovery marker: on with none used, the count once used, nothing when off and unused", () => {
	assert.equal(recoveryMarkerLabel({ recoverOnFailure: true, maxRecoveries: 1, recoveryCount: 0 }), "Recovery");
	assert.equal(recoveryMarkerLabel({ recoverOnFailure: true, maxRecoveries: 1, recoveryCount: 1 }), "Recovery 1/1");
	assert.equal(recoveryMarkerLabel({ recoverOnFailure: true, maxRecoveries: 2, recoveryCount: 1 }), "Recovery 1/2");
	// Turned off after a recovery ran: the used budget stays visible.
	assert.equal(recoveryMarkerLabel({ recoverOnFailure: false, maxRecoveries: 1, recoveryCount: 1 }), "Recovery 1/1");
	assert.equal(recoveryMarkerLabel({ recoverOnFailure: false, maxRecoveries: 1, recoveryCount: 0 }), null);
	// An older server sends none of the fields: no marker.
	assert.equal(recoveryMarkerLabel({}), null);
});

test("the step details list Recover on failure, Max recoveries and the recovery count", () => {
	assert.deepEqual(recoveryDetails({ recoverOnFailure: true, maxRecoveries: 2, recoveryCount: 1 }), [
		{ label: "Recover on failure", value: "on" },
		{ label: "Max recoveries", value: "2" },
		{ label: "Recoveries used", value: "Recovery 1/2" },
	]);
	assert.deepEqual(
		recoveryDetails({}).map((l) => l.value),
		["off", "1", "Recovery 0/1"],
		"the defaults of an older server",
	);
});

test("the recovery model reads as the model, or CLI default when none is set", () => {
	assert.equal(recoveryModelLabel("sonnet"), "sonnet");
	assert.equal(recoveryModelLabel(" opus "), "opus");
	assert.equal(recoveryModelLabel(null), "CLI default");
	assert.equal(recoveryModelLabel(undefined), "CLI default");
	assert.equal(recoveryModelLabel(""), "CLI default");
});

test("Max recoveries: an integer ≥ 0; blank or invalid falls back to the default 1", () => {
	assert.equal(parseMaxRecoveries("3"), 3);
	assert.equal(parseMaxRecoveries("0"), 0);
	assert.equal(parseMaxRecoveries("2.7"), 2);
	assert.equal(parseMaxRecoveries("-4"), 0);
	assert.equal(parseMaxRecoveries(""), 1);
	assert.equal(parseMaxRecoveries("abc"), 1);
});

test("`recovering` is an active status, and a working one", () => {
	assert.ok(ACTIVE_WORKFLOW_STATUSES.includes("recovering"));
	assert.equal(isActiveWorkflowStatus("recovering"), true);
	assert.equal(isActiveWorkflowStatus("running"), true);
	for (const final of ["completed", "failed", "cancelled", "draft", null, undefined]) {
		assert.equal(isActiveWorkflowStatus(final), false, String(final));
	}
	assert.equal(isWorkingWorkflowStatus("recovering"), true);
	assert.equal(isWorkingWorkflowStatus("waiting"), false);
});

test("Recovery notes are recognised so their before → after reads as the recovery's record", () => {
	assert.equal(isRecoveryNote("Recovery: acceptance_criteria: goodbye → hello"), true);
	assert.equal(isRecoveryNote("Recovery gave up: the budget is spent"), true);
	assert.equal(isRecoveryNote("A plain operator note"), false);
	assert.equal(isRecoveryNote(null), false);
});

// ---- Event summaries ----------------------------------------------------------------

test("step.recovery events read as prose: started, relaunched, gave_up, with the reason or the changes", () => {
	const started = summarizeEvent("step.recovery", {
		step_id: "s",
		order_index: 0,
		action: "started",
		reason: "the judge rejected it",
		changes: "",
		recovery_count: 1,
		max_recoveries: 1,
	});
	assert.equal(started.headline, "Failure recovery started: the judge rejected it");
	assert.equal(started.tone, "warn");
	assert.ok(started.facts.some((f) => f.label === "Recoveries used" && f.value === "1 of 1"));

	const relaunched = summarizeEvent("step.recovery", {
		action: "relaunched",
		reason: "the judge rejected it",
		changes: "acceptance_criteria: out.txt contains goodbye → out.txt contains hello",
		summary: "The criteria contradicted the task.",
	});
	assert.equal(relaunched.headline, "Failure recovery relaunched the workflow: acceptance_criteria: out.txt contains goodbye → out.txt contains hello");
	assert.equal(relaunched.text, "The criteria contradicted the task.");
	assert.ok(relaunched.facts.some((f) => f.label === "Why the step failed" && f.value === "the judge rejected it"));

	const gaveUp = summarizeEvent("step.recovery", { action: "gave_up", reason: "the budget is spent", changes: "" });
	assert.equal(gaveUp.headline, "Failure recovery gave up: the budget is spent");
	assert.equal(gaveUp.tone, "danger");

	// The lifted keys are not repeated as facts.
	for (const s of [started, relaunched, gaveUp]) {
		assert.ok(!s.facts.some((f) => ["Action", "Reason", "Changes"].includes(f.label)));
	}
	// A newer action still reads.
	assert.equal(recoverySummary({ action: "paused_for_review", reason: "x" }).headline, "Failure recovery paused for review: x");
	assert.equal(recoverySummary({ action: "relaunched", changes: "" }).headline, "Failure recovery relaunched the workflow: no plan changes");
});

test("step.recovery has a kind label and its own badge tone; `recovering` status events are not 'info'", () => {
	assert.equal(kindLabel("step.recovery"), "Failure recovery");
	assert.equal(badgeClass("step.recovery"), "badge badge--recovering");
	const status = summarizeEvent("workflow.status_changed", { from: "running", to: "recovering" });
	assert.equal(status.headline, "running → recovering");
	assert.equal(status.tone, "warn");
	const plan = summarizeEvent("workflow.plan", {
		name: "wf",
		status: "recovering",
		steps: [{ step_id: "a", order_index: 0, status: "failed", description: "a", recover_on_failure: true, max_recoveries: 2, recovery_count: 1 }],
	});
	assert.equal(plan.plan?.steps[0]?.note, "recovery 1/2");
});

// ---- Canvas ---------------------------------------------------------------------------

function step(id, orderIndex, patch = {}) {
	return {
		id,
		orderIndex,
		description: `${id} work`,
		status: "pending",
		kind: "task",
		useSubagent: true,
		acceptanceCriteria: "must pass",
		maxRetries: 0,
		retryCount: 0,
		...patch,
	};
}

test("the canvas draws the failed step a recovery is working on as `recovering`, and focuses it", () => {
	const graph = layoutWorkflow([step("a", 0, { status: "done" }), step("b", 1, { status: "failed", recovering: true }), step("c", 2)]);
	const b = graph.nodes.find((n) => n.id === "b");
	assert.equal(b?.state, "recovering");
	assert.equal(focusNodeId(graph.nodes), "b");
	// Without the flag the step stays failed; the flag never repaints a non-failed step.
	assert.equal(layoutWorkflow([step("b", 0, { status: "failed" })]).nodes.find((n) => n.id === "b")?.state, "failed");
	assert.equal(layoutWorkflow([step("b", 0, { status: "done", recovering: true })]).nodes.find((n) => n.id === "b")?.state, "done");
});

test("recoveringStepId picks the failed step with the toggle, only while the workflow is recovering", () => {
	const steps = [
		{ stepId: "a", status: "failed", recoverOnFailure: false },
		{ stepId: "b", status: "failed", recoverOnFailure: true },
		{ stepId: "c", status: "pending", recoverOnFailure: true },
	];
	assert.equal(recoveringStepId(steps, "recovering"), "b");
	assert.equal(recoveringStepId(steps, "running"), null);
	assert.equal(recoveringStepId([{ stepId: "x", status: "failed" }], "recovering"), "x");
	assert.equal(recoveringStepId([{ stepId: "x", status: "done" }], "recovering"), null);
});

// ---- Component wiring (read from source) ------------------------------------------------

test("types: the recovery fields, the recovering status and the step.recovery event data", () => {
	const types = read("../ui/src/api/types.ts");
	for (const needle of [
		'"recovering"',
		"recoverOnFailure?: boolean",
		"maxRecoveries?: number",
		"recoveryCount?: number",
		"recoveryModel?: string | null",
		"recover_on_failure?: boolean",
		"max_recoveries?: number",
		"recovery_count?: number",
		"recovery_model?: string | null",
		"export interface StepRecoveryEventData",
		'export type StepRecoveryAction = "started" | "relaunched" | "gave_up"',
	]) {
		assert.ok(types.includes(needle), needle);
	}
});

test("badges: `recovering` has its own tone and a pulsing dot; the step marker exists", () => {
	const badges = read("../ui/src/components/Badges.tsx");
	assert.match(badges, /recovering: "badge badge--recovering"/);
	assert.match(badges, /status === "running" \|\| status === "recovering"/);
	assert.match(badges, /export function RecoveryMarker/);
	const css = read("../ui/src/styles/global.css");
	assert.match(css, /\.badge--recovering \{/);
	assert.match(css, /\.badge--recovery \{/);
	assert.match(css, /--recovery-500:/);
	assert.match(css, /\.wf-state--recovering \{/);
	// The table and the detail both render the status through StatusBadge.
	assert.match(read("../ui/src/components/WorkflowsTable.tsx"), /<StatusBadge status=\{w\.status\} \/>/);
	assert.match(read("../ui/src/components/WorkflowDetail.tsx"), /<StatusBadge status=\{w\.status\} \/>/);
});

test("the step list and the canvas show the recovery marker; the list shows the recovery details", () => {
	const list = read("../ui/src/components/StepCanvas.tsx");
	assert.match(list, /<RecoveryMarker step=\{step\} \/>/);
	assert.match(list, /recoveryDetails\(step\)/);
	assert.match(list, /data-step-recovery/);
	const canvas = read("../ui/src/components/WorkflowCanvas.tsx");
	assert.match(canvas, /data-recovery-marker/);
	assert.match(canvas, /recoveringStepId\(list, workflowStatus\)/);
});

test("the workflow detail shows the recovery model (CLI default when none)", () => {
	const detail = read("../ui/src/components/WorkflowDetail.tsx");
	assert.match(detail, /Recovery model/);
	assert.match(detail, /recoveryModelLabel\(w\.recoveryModel\)/);
	assert.match(detail, /<WorkflowCanvas steps=\{detail\.steps\} workflowStatus=\{w\.status\} \/>/);
});

test("both step editors have Recover on failure and Max recoveries (default 1, min 0, only with the toggle)", () => {
	const fields = read("../ui/src/components/RecoveryFields.tsx");
	assert.match(fields, /Recover on failure/);
	assert.match(fields, /Max recoveries/);
	assert.match(fields, /min=\{0\}/);
	assert.match(fields, /disabled=\{disabled \|\| !recoverOnFailure\}/);

	const remote = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(remote, /<RecoveryFields/);
	assert.match(remote, /recoverOnFailure: false,\n\tmaxRecoveries: DEFAULT_MAX_RECOVERIES,/);
	assert.match(remote, /recover_on_failure: form\.recoverOnFailure,/);
	assert.match(remote, /max_recoveries: Math\.max\(0, Math\.floor\(form\.maxRecoveries\)\),/);
	assert.match(remote, /recoverOnFailure: step\.recover_on_failure === true,/);
	// `recovering` counts as a run in progress there (schedule lock, run state), and so does `quota_wait`.
	assert.match(remote, /SCHEDULE_BUSY_STATUSES = new Set\(\["running", "recovering", "waiting", "paused", "quota_wait", "deleting"\]\)/);
	assert.match(remote, /const isRunningOnClient = isActiveWorkflowStatus\(selected\?\.status\)/);

	const templates = read("../ui/src/components/TemplatesPanel.tsx");
	assert.match(templates, /<RecoveryFields/);
	assert.match(templates, /recoverOnFailure: false,\n\tmaxRecoveries: DEFAULT_MAX_RECOVERIES,/);
	assert.equal((templates.match(/recoverOnFailure: step\.recoverOnFailure === true,/g) ?? []).length, 2, "agent and command steps both save it");
});

test("event feed and step notes: step.recovery is summarised, Recovery notes are marked", () => {
	assert.match(read("../ui/src/lib/eventSummary.ts"), /case "step\.recovery":/);
	assert.match(read("../ui/src/components/StepNotes.tsx"), /isRecoveryNote\(note\.content\)/);
	assert.match(read("../ui/src/components/StepTimeline.tsx"), /isRecoveryNote\(note\.content\)/);
});
