/**
 * The change of agent on the dashboard (contracts S4 and S5 on the page): the "Agent changed" line of the
 * event feed, its label and explanation, the "Recovery agent" fact of the workflow detail, the remote
 * workflows panel's current agent, and the dashboard's text, which must not say that an agent cannot
 * change. The pure rules are loaded from ui/src/lib; the components are read from their sources, as
 * test/failure-recovery-ui.test.mjs does.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { badgeClass, kindLabel, kindTip } from "../ui/src/api/kinds.ts";
import { summarizeEvent } from "../ui/src/lib/eventSummary.ts";
import { recoveryAgentLabel } from "../ui/src/lib/recovery.ts";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const UI_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ui", "src");

/** Every source file of the dashboard, as [relative path, text]. */
function dashboardSources(dir = UI_SRC, base = UI_SRC) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return dashboardSources(full, base);
		if (!/\.(ts|tsx|css)$/.test(entry.name)) return [];
		return [[path.relative(base, full), fs.readFileSync(full, "utf8")]];
	});
}

const KIND = "workflow.agent_changed";
const facts = (summary) => summary.facts.map((f) => [f.label, f.value]);

// ---- The label, the explanation and the tone --------------------------------------

test("workflow.agent_changed is labelled \"Agent changed\", with an explanation of its own", () => {
	assert.equal(kindLabel(KIND), "Agent changed");
	const tip = kindTip(KIND);
	assert.ok(tip.length > 60, "a real explanation, not a placeholder");
	assert.doesNotMatch(tip, /^Raw event kind/, "not the generic text of a kind this dashboard does not know");
	assert.match(tip, /agent/i);
	assert.match(tip, /next step/i, "says when the new agent takes over");
	assert.equal(badgeClass(KIND), "badge badge--info");
});

test("the tooltip of \"Workflow updated\" still says the agent can change", () => {
	assert.match(kindTip("workflow.updated"), /agent[^.]*changed/i);
});

// ---- The headline ------------------------------------------------------------------

test("the headline names both agents and the step, and the details have the model and the effort", () => {
	const s = summarizeEvent(KIND, { from: "claude", to: "codex", step_number: 5, model: null, effort: null });
	assert.equal(s.headline, "Agent changed from claude to codex at step 5");
	assert.equal(s.tone, "info");
	assert.deepEqual(facts(s), [
		["Model", "CLI default"],
		["Effort", "CLI default"],
	]);
});

test("without a step number the headline has no step", () => {
	assert.equal(summarizeEvent(KIND, { from: "claude", to: "codex", step_number: null }).headline, "Agent changed from claude to codex");
	assert.equal(summarizeEvent(KIND, { from: "claude", to: "codex" }).headline, "Agent changed from claude to codex");
});

test("a model and an effort the change names are shown as they are, and the step's id is not", () => {
	const s = summarizeEvent(KIND, {
		from: "claude",
		to: "codex",
		step_number: 2,
		model: "gpt-x",
		effort: "xhigh",
		step_id: "9b1d2c3e4f5a6b7c",
	});
	assert.equal(s.headline, "Agent changed from claude to codex at step 2");
	assert.deepEqual(facts(s), [
		["Model", "gpt-x"],
		["Effort", "xhigh"],
	]);
	assert.equal(s.facts.find((f) => f.label === "Model")?.mono, true);
	assert.equal(s.facts.some((f) => /step/i.test(f.label)), false, "the step's id and number are in the headline, not repeated");
});

// ---- A payload from another program: missing, null or of another type --------------------

test("a payload with missing, null or wrong fields still gives a readable line, and no error", () => {
	const cases = [
		[{}, "Agent changed"],
		[null, "Agent changed"],
		[undefined, "Agent changed"],
		["a string", "Agent changed"],
		[["an", "array"], "Agent changed"],
		[{ from: 5, to: {}, step_number: "x", model: 3, effort: [] }, "Agent changed"],
		[{ from: null, to: "codex", step_number: 0 }, "Agent changed to codex"],
		[{ from: "claude", to: "codex", step_number: 5.5 }, "Agent changed from claude to codex"],
		[{ from: "   ", to: "codex", step_number: -1 }, "Agent changed to codex"],
		[{ from: "claude", to: null, step_number: 3 }, "Agent changed from claude at step 3"],
	];
	for (const [payload, headline] of cases) {
		const s = summarizeEvent(KIND, payload);
		assert.equal(s.headline, headline, `payload ${JSON.stringify(payload)}`);
		assert.equal(s.tone, "info");
		assert.deepEqual(
			facts(s).filter(([label]) => label === "Model" || label === "Effort").length,
			2,
			"the model and the effort are always there, as the CLI default when unknown",
		);
		for (const f of s.facts) assert.equal(typeof f.value, "string", "every fact is printable text");
	}
});

test("a wrong-typed model or effort reads as the CLI default, not as a guess", () => {
	const s = summarizeEvent(KIND, { from: "claude", to: "codex", model: 3, effort: {} });
	assert.deepEqual(facts(s), [
		["Model", "CLI default"],
		["Effort", "CLI default"],
	]);
});

test("a string or an array payload adds no junk facts (its characters are not fields)", () => {
	assert.deepEqual(facts(summarizeEvent(KIND, "text")), [
		["Model", "CLI default"],
		["Effort", "CLI default"],
	]);
});

test("other kinds keep their empty-payload rule: no payload, no line", () => {
	assert.equal(summarizeEvent("step.done", {}).headline, null);
	assert.equal(summarizeEvent("step.done", null).headline, null);
	assert.equal(summarizeEvent("step.done", null).facts.length, 0);
});

test("the event feed shows the agent change's line even when its payload is empty", () => {
	const src = read("../ui/src/components/EventPayload.tsx");
	assert.match(src, /const s = summarizeEvent\(kind, data\);/);
	assert.match(src, /if \(!s\.headline && \(!data \|\| Object\.keys\(data\)\.length === 0\)\) return null;/, "empty payloads show no line unless the summary has a headline");
});

// ---- The recovery agent: the event feed and the detail -----------------------------------

test("a workflow event's recovery agent is shown as an id, as \"Workflow's agent\" for null, and not at all when absent", () => {
	const named = summarizeEvent("workflow.created", { name: "A", agent: "claude", recovery_agent: "codex" });
	assert.deepEqual(facts(named).filter(([l]) => l === "Recovery agent"), [["Recovery agent", "codex"]]);
	const own = summarizeEvent("workflow.updated", { name: "A", agent: "claude", recovery_agent: null });
	assert.deepEqual(facts(own).filter(([l]) => l === "Recovery agent"), [["Recovery agent", "Workflow's agent"]]);
	const absent = summarizeEvent("workflow.created", { name: "A", agent: "claude" });
	assert.equal(facts(absent).some(([l]) => l === "Recovery agent"), false);
	const wrongType = summarizeEvent("workflow.plan", { name: "A", status: "draft", steps: [], recovery_agent: 7 });
	assert.equal(facts(wrongType).some(([l]) => l === "Recovery agent"), false, "a number is no agent id");
	const plan = summarizeEvent("workflow.plan", { name: "A", status: "draft", steps: [], recovery_agent: null });
	assert.deepEqual(facts(plan).filter(([l]) => l === "Recovery agent"), [["Recovery agent", "Workflow's agent"]]);
});

test("the detail's recovery agent label: the id, or \"Workflow's agent\" for null or blank", () => {
	assert.equal(recoveryAgentLabel("codex"), "codex");
	assert.equal(recoveryAgentLabel("  codex  "), "codex");
	assert.equal(recoveryAgentLabel(null), "Workflow's agent");
	assert.equal(recoveryAgentLabel(undefined), "Workflow's agent");
	assert.equal(recoveryAgentLabel("   "), "Workflow's agent");
});

test("the workflow detail shows \"Recovery agent\" beside the recovery model and effort, and nothing when the key is absent", () => {
	const src = read("../ui/src/components/WorkflowDetail.tsx");
	assert.match(src, /data-recovery-agent/);
	assert.match(src, /<span className="wf-recovery-model__label">Recovery agent<\/span>/);
	assert.match(src, /\{w\.recoveryAgent !== undefined \? \(/, "rendered only when the key is present (null included)");
	assert.match(src, /\{recoveryAgentLabel\(w\.recoveryAgent\)\}/);
	const effort = src.indexOf("data-recovery-effort");
	const agent = src.indexOf("data-recovery-agent");
	assert.ok(effort > 0 && agent > effort, "after the recovery effort, in the same header row");
	const type = read("../ui/src/api/types.ts");
	assert.match(type, /recoveryAgent\?: string \| null;/);
});

// ---- The remote workflows panel: the current agent -------------------------------------------

test("the remote workflows panel shows each workflow's agent from the server's row, the current one", () => {
	const src = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(src, /<AgentBadge agent=\{w\.agent\} \/>/, "the list's agent column reads the row the server answers");
	assert.match(src, /const selected = detail\?\.remote_workflow \?\? workflows\?\.find/, "the open workflow is the server's detail, or its row");
	assert.match(src, /<span>\{selected\.agent\}<\/span>/);
});

// ---- The dashboard's text: no line says that the agent cannot change ---------------------------

// A sentence that says the agent of a workflow is fixed. "Never reported its agent" is a fact about the
// hub's reports, not a claim that the agent cannot change, so it is not in the list.
const CHANGE_VERB = "(change[ds]?|switch(ed)?|edit(ed)?)";
const CANNOT_CHANGE = [
	new RegExp(`\\bagents?\\b[^"'\`\\n]{0,60}\\b(cannot|can't|can not|can’t)\\s+(be\\s+)?${CHANGE_VERB}\\b`, "i"),
	new RegExp(`\\bagents?\\b[^"'\`\\n]{0,60}\\b(never|not)\\s+(be\\s+)?${CHANGE_VERB}\\b`, "i"),
	new RegExp(`\\b(cannot|can't|can not|can’t)\\s+(be\\s+)?${CHANGE_VERB}\\b[^"'\`\\n]{0,40}\\bagents?\\b`, "i"),
	/\bagents?\b[^"'`\n]{0,40}\b(is|are)\s+(fixed|set once|fixed at creation|fixed when)\b/i,
];

test("no dashboard text says that an agent cannot change", () => {
	const hits = [];
	const sources = dashboardSources();
	assert.ok(sources.length > 50, "the scan reads the dashboard's sources");
	// The patterns are live: a sentence that does say the agent is fixed is caught.
	for (const sample of ["The agent cannot be changed.", "Its agent is fixed at creation.", "You can't switch the agent."]) {
		assert.ok(CANNOT_CHANGE.some((p) => p.test(sample)), `caught: ${sample}`);
	}
	for (const [file, text] of sources) {
		if (file.endsWith(".css")) continue;
		for (const [index, line] of text.split("\n").entries()) {
			for (const pattern of CANNOT_CHANGE) if (pattern.test(line)) hits.push(`${file}:${index + 1}: ${line.trim()}`);
		}
	}
	assert.deepEqual(hits, []);
});

// ---- Fits at 390 px: the lines wrap inside their column ----------------------------------------

test("at phone width the detail's recovery facts wrap, and the event lines wrap inside their column", () => {
	const css = read("../ui/src/styles/global.css");
	// The phone block that encloses the workflow detail's rules: the last one opened before their comment.
	const detailNote = css.indexOf("/* Workflow detail: header facts wrap");
	const phoneStart = css.lastIndexOf("@media (max-width: 640px) {", detailNote);
	const phone = css.slice(phoneStart, css.indexOf("\n}\n", detailNote) + 3);
	assert.match(phone, /\.wf-recovery-model \{ flex-wrap: wrap; white-space: normal; \}/);
	assert.match(phone, /\.event \.body \{ min-width: 0; overflow-wrap: anywhere; \}/);
	assert.doesNotMatch(css.slice(css.indexOf(".ev-headline {"), css.indexOf(".ev-headline {") + 120), /nowrap/);
});
