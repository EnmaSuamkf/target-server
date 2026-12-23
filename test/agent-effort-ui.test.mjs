/**
 * Effort levels in the dashboard, without a browser: the levels each agent takes
 * (ui/src/lib/efforts.ts, compared with the server's efforts.mjs), the pickers and
 * the rule that clears a level the new agent does not have (ui/src/lib/standalone.ts),
 * the recovery effort (lib/recovery.ts), the event summaries (lib/eventSummary.ts),
 * and, read from the sources, the wiring of the components that show and edit them
 * and the layout rules that keep them inside a phone and a desktop.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { ALL_EFFORT_LEVELS as SERVER_ALL_LEVELS, EFFORT_LEVELS as SERVER_LEVELS } from "../efforts.mjs";
import { ALL_EFFORT_LEVELS, EFFORT_LEVELS, effortInModelId, effortLabel, effortLevels } from "../ui/src/lib/efforts.ts";
import { recoveryEffortLabel } from "../ui/src/lib/recovery.ts";
import { summarizeEvent } from "../ui/src/lib/eventSummary.ts";
import {
	effortChoices,
	effortHint,
	INHERIT_ALL,
	remoteStandaloneSettings,
	standaloneFacts,
	standaloneSettings,
	withStandaloneSetting,
} from "../ui/src/lib/standalone.ts";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

const CLAUDE = ["low", "medium", "high", "xhigh", "max"];
const COPILOT = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const values = (choices) => choices.map((c) => c.value);

// ---- The table -------------------------------------------------------------------

test("the dashboard's levels are the server's, runner by runner, in the same order", () => {
	assert.deepEqual(EFFORT_LEVELS, SERVER_LEVELS);
	assert.deepEqual([...ALL_EFFORT_LEVELS], [...SERVER_ALL_LEVELS]);
	assert.deepEqual([...ALL_EFFORT_LEVELS], COPILOT, "every level any agent takes, in order");
});

test("the levels an agent offers: its own, every level when none is chosen, and none for an agent with no levels", () => {
	assert.deepEqual([...effortLevels("claude")], CLAUDE);
	assert.deepEqual([...effortLevels("copilot")], COPILOT);
	assert.deepEqual([...effortLevels(null)], COPILOT, "no agent chosen: the levels the hub checks");
	assert.deepEqual([...effortLevels("cursor")], []);
	assert.deepEqual([...effortLevels("free-code")], []);
	assert.deepEqual([...effortLevels("a-newer-agent")], [], "an agent this dashboard does not know offers none");
});

test("Cursor and free-code take their effort in the model id; the others do not", () => {
	assert.equal(effortInModelId("cursor"), true);
	assert.equal(effortInModelId("free-code"), true);
	for (const runner of ["claude", "copilot", "codex", null, "a-newer-agent"]) {
		assert.equal(effortInModelId(runner), false, String(runner));
	}
});

test("the level words: the CLI's names, with xhigh spelled out, and an unknown level shown as it came", () => {
	assert.deepEqual(COPILOT.map(effortLabel), ["None", "Minimal", "Low", "Medium", "High", "Extra high", "Max"]);
	assert.equal(effortLabel("turbo"), "turbo");
});

// ---- The pickers ----------------------------------------------------------------

test("the picker offers the levels of the chosen agent, with a stored level it lacks kept as an option of its own", () => {
	assert.deepEqual(values(effortChoices("claude", null)), CLAUDE);
	assert.deepEqual(values(effortChoices("copilot", null)), COPILOT);
	assert.deepEqual(values(effortChoices(null, null)), COPILOT, "no agent: every level");
	assert.deepEqual(effortChoices("claude", "high").map((c) => c.label), ["Low", "Medium", "High", "Extra high", "Max"]);
	assert.deepEqual(effortChoices("claude", "minimal").at(-1), { value: "minimal", label: "Minimal (kept)" });
	assert.deepEqual(effortChoices("cursor", null), [], "Cursor: nothing but inherited");
	assert.deepEqual(effortChoices("cursor", "high").map((c) => c.value), ["high"], "a stored one from a hub is kept");
});

test("the hint is one line: the model-id explanation with an example for Cursor and free-code, and the hub's check when no agent is chosen", () => {
	for (const runner of ["cursor", "free-code"]) {
		const hint = effortHint(runner);
		assert.doesNotMatch(hint, /\n/, runner);
		assert.match(hint, /has no effort levels: the effort goes in the model id, e\.g\. claude-opus-4-8\[effort=high\]/, runner);
		assert.match(hint, /\(add it as a custom model\)\.$/, runner);
	}
	assert.match(effortHint("free-code"), /^Free Code has no effort levels/);
	assert.equal(effortHint("claude"), "Blank = inherited.");
	const none = effortHint(null);
	assert.doesNotMatch(none, /\n/);
	assert.match(none, /No agent chosen: every level any agent takes is offered, and the hub checks it/);
});

test("changing the agent clears an effort level the new agent does not have, and keeps one it has", () => {
	const at = (runner, effort) => ({ ...INHERIT_ALL, standaloneRunner: runner, standaloneEffort: effort });
	assert.equal(withStandaloneSetting(at("claude", "high"), "standaloneRunner", "codex").standaloneEffort, "high", "both have it");
	assert.equal(withStandaloneSetting(at("claude", "high"), "standaloneRunner", "copilot").standaloneEffort, "high");
	assert.equal(withStandaloneSetting(at("claude", "high"), "standaloneRunner", "cursor").standaloneEffort, null, "Cursor has none");
	assert.equal(withStandaloneSetting(at("claude", "high"), "standaloneRunner", "free-code").standaloneEffort, null);
	assert.equal(withStandaloneSetting(at("copilot", "minimal"), "standaloneRunner", "claude").standaloneEffort, null, "Claude has no minimal");
	assert.equal(withStandaloneSetting(at("copilot", "minimal"), "standaloneRunner", "").standaloneEffort, "minimal", "no agent: every level");
	assert.equal(withStandaloneSetting(at("claude", "high"), "standaloneRunner", "").standaloneEffort, "high");
	assert.equal(withStandaloneSetting(at("claude", "turbo"), "standaloneRunner", "").standaloneEffort, null, "no agent: an unknown level is not one it checks");
	// The picker's "Inherited" is a blank value: no agent chosen.
	// The same agent keeps everything; the model still goes back, as before.
	assert.deepEqual(withStandaloneSetting(at("claude", "high"), "standaloneRunner", "claude"), at("claude", "high"));
});

test("typing an effort sets it; blank is inherited", () => {
	assert.equal(withStandaloneSetting(at("claude", null), "standaloneEffort", " max ").standaloneEffort, "max");
	assert.equal(withStandaloneSetting(at("claude", "max"), "standaloneEffort", "  ").standaloneEffort, null);
	assert.equal(withStandaloneSetting(at("claude", "max"), "standaloneModel", "opus").standaloneEffort, "max", "another setting leaves it alone");

	function at(runner, effort) {
		return { ...INHERIT_ALL, standaloneRunner: runner, standaloneEffort: effort };
	}
});

// ---- What a standalone step says of its effort ---------------------------------------

test("the step's effort is one of its settings: its level's words, or inherited when it sets none", () => {
	const set = standaloneFacts({ kind: "standalone", standaloneEffort: "xhigh" }).find((f) => f.label === "Effort");
	assert.deepEqual([set.value, set.own, set.short], ["Extra high", true, "Effort"]);
	const inherited = standaloneFacts({ kind: "standalone", standaloneEffort: null }).find((f) => f.label === "Effort");
	assert.deepEqual([inherited.value, inherited.own], ["inherited", false]);
	const unknown = standaloneFacts({ kind: "standalone", standaloneEffort: "turbo" }).find((f) => f.label === "Effort");
	assert.deepEqual([unknown.value, unknown.own], ["turbo", true], "a level no words exist for is shown as the hub sent it");
});

test("a remote step and a template step read their effort from the same settings", () => {
	assert.equal(remoteStandaloneSettings({ standalone_effort: "low" }).standaloneEffort, "low");
	assert.equal(remoteStandaloneSettings({}).standaloneEffort, null, "absent from an older server: inherited");
	assert.equal(standaloneSettings({ standaloneEffort: "max" }).standaloneEffort, "max");
	assert.equal(standaloneSettings({}).standaloneEffort, null);
});

// ---- The recovery effort -----------------------------------------------------------

test("the workflow's recovery effort reads as the level, or the CLI default when none is set; an unknown one as it came", () => {
	assert.equal(recoveryEffortLabel("high"), "high");
	assert.equal(recoveryEffortLabel(" xhigh "), "xhigh");
	assert.equal(recoveryEffortLabel("turbo"), "turbo");
	assert.equal(recoveryEffortLabel(null), "CLI default");
	assert.equal(recoveryEffortLabel(undefined), "CLI default", "an older server sends no key");
	assert.equal(recoveryEffortLabel(""), "CLI default");
});

// ---- Event summaries ----------------------------------------------------------------

const fact = (summary, label) => summary.facts.find((f) => f.label === label);

test("event summaries name the recovery effort, with its level or the CLI default", () => {
	assert.deepEqual(
		fact(summarizeEvent("workflow.created", { name: "wf", agent: "claude", recovery_effort: "high" }), "Recovery effort"),
		{ label: "Recovery effort", value: "high", mono: true },
	);
	assert.equal(
		fact(summarizeEvent("workflow.updated", { name: "wf", recovery_effort: null }), "Recovery effort")?.value,
		"CLI default",
		"a null the hub sent is said",
	);
	assert.equal(fact(summarizeEvent("workflow.created", { name: "wf" }), "Recovery effort"), undefined, "a hub that sends no key says nothing");
	assert.equal(fact(summarizeEvent("workflow.plan", { name: "wf", status: "draft", recovery_effort: "max", steps: [] }), "Recovery effort")?.value, "max");
});

test("event summaries name the standalone effort, and a plan's standalone step says the level it sets", () => {
	assert.equal(
		fact(summarizeEvent("step.added", { order_index: 0, description: "x", standalone_effort: "max" }), "Standalone effort")?.value,
		"max",
	);
	const { plan } = summarizeEvent("workflow.plan", {
		name: "wf",
		status: "draft",
		steps: [
			{ step_id: "a", order_index: 0, description: "one", kind: "standalone", use_subagent: false, standalone_effort: "low" },
			{ step_id: "b", order_index: 1, description: "two", kind: "standalone", use_subagent: false, standalone_effort: null },
			{ step_id: "c", order_index: 2, description: "three", kind: "task", use_subagent: true, standalone_effort: "low" },
		],
	});
	assert.deepEqual(plan.steps.map((s) => s.note), ["standalone · effort low", "standalone", "subagent"], "inherited is not news; an agent step has none");
});

// ---- Components (read from the sources) -----------------------------------------------

test("the standalone fields have an Effort picker beside the model, with the same words as the other pickers", () => {
	const src = read("../ui/src/components/StandaloneStepFields.tsx");
	const model = src.indexOf('<Field label="Model"');
	const effort = src.indexOf('picker("standaloneEffort", "Effort", effortChoices(value.standaloneRunner, value.standaloneEffort), effortHint(value.standaloneRunner))');
	const permissions = src.indexOf('picker("standalonePermissionMode"');
	assert.ok(model > 0 && effort > model && effort < permissions, "after the model, before the permissions");
	// The same picker as the others: a real label, the blank option first, and a data attribute for the tests.
	assert.match(src, /<Field label=\{label\} \{\.\.\.\(hint \? \{ hint \} : \{\}\)\}>/);
	assert.match(src, /<option value="">Inherited<\/option>/);
	assert.match(src, /data-standalone-field=\{field\}/);
});

test("the workflow detail shows the recovery effort beside the recovery model, with the CLI default when none", () => {
	const detail = read("../ui/src/components/WorkflowDetail.tsx");
	assert.match(detail, /recoveryEffortLabel\(w\.recoveryEffort\)/);
	assert.match(detail, /<span className="wf-recovery-model__label">Recovery effort<\/span>/);
	const model = detail.indexOf("data-recovery-model");
	const effort = detail.indexOf("data-recovery-effort");
	const close = detail.indexOf("wf-close");
	assert.ok(model > 0 && effort > model && effort < close, "in the header, right after the model");
});

test("the standalone step's effort reaches the detail through its settings: the canvas card, its tooltip and the step list", () => {
	// The canvas card, the step list and the plan all read the step's facts; the effort is one of them.
	assert.match(read("../ui/src/components/WorkflowCanvas.tsx"), /standaloneFactsLine\(standalone\)/);
	assert.match(read("../ui/src/components/StepCanvas.tsx"), /<StandaloneFacts step=\{step\} className="step-card__standalone" \/>/);
	assert.match(read("../ui/src/lib/standalone.ts"), /fact\("Effort", "Effort", own\.standaloneEffort, effortLabel\)/);
});

test("the API types carry the effort on the settings, the workflow and the remote workflow", () => {
	const types = read("../ui/src/api/types.ts");
	assert.match(types, /\tstandaloneEffort: string \| null;/);
	assert.match(types, /\tstandalone_effort: string \| null;/);
	assert.match(types, /\trecoveryEffort\?: string \| null;/);
	assert.match(types, /\trecovery_effort\?: string \| null;/);
});

test("the template editor and the remote step form both take the effort through the shared fields", () => {
	assert.match(read("../ui/src/components/TemplatesPanel.tsx"), /value=\{standaloneSettings\(step\)\}/);
	assert.match(read("../ui/src/components/RemoteWorkflowsPanel.tsx"), /<StandaloneStepFields/);
	assert.match(read("../ui/src/components/RemoteWorkflowsPanel.tsx"), /\.\.\.remoteStepKindPayload\(form, stored\),/);
});

// ---- Layout -----------------------------------------------------------------------------

test("the five fields stack on a phone, take three columns from the tablet breakpoint up, and never have a fixed width", () => {
	const css = read("../ui/src/styles/global.css");
	assert.match(css, /@media \(min-width: 900px\) \{\s+\.standalone-fields__grid \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/);
	assert.match(css, /@media \(max-width: 640px\) \{\s+\.standalone-fields__grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
	assert.match(css, /\.standalone-fields__grid \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
	assert.match(css, /\.standalone-fields \.select \{ text-overflow: ellipsis; \}/);
	// The effort hint wraps with its picker; the header chip wraps on a phone, as the model's does.
	assert.match(css, /\.wf-recovery-model \{ flex-wrap: wrap; white-space: normal; \}/);
});

test("the canvas card's five settings take two rows of three, so the fixed-height card keeps its height", () => {
	const css = read("../ui/src/styles/global.css");
	assert.match(css, /\.wf-card-facts \{\s*display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/);
	assert.doesNotMatch(css, /\.wf-card-facts \{[^}]*repeat\(2,/);
});
