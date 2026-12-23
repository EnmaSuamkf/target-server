/**
 * Standalone steps in the dashboard, without a browser: the pure rules
 * (ui/src/lib/standalone.ts, canvasLayout.ts, eventSummary.ts) and, read from
 * the sources, the wiring of the components that show them (canvas, step list,
 * timeline, usage) and edit them (remote workflows, templates).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { layoutWorkflow } from "../ui/src/lib/canvasLayout.ts";
import { summarizeEvent } from "../ui/src/lib/eventSummary.ts";
import {
	ALL_RUNNERS,
	hasHubOnlySettings,
	INHERIT_ALL,
	permissionChoices,
	remoteStandaloneSettings,
	remoteStepKindPayload,
	runnerChoices,
	sandboxChoices,
	sessionTotals,
	standaloneFacts,
	standaloneFactsLine,
	standaloneSessionStep,
	standaloneSettings,
	standaloneUnsupportedReason,
	suggestedModels,
	templateKindPatch,
	templateUnsupportedReason,
	withStandaloneSetting,
} from "../ui/src/lib/standalone.ts";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");

const OWN = {
	standaloneRunner: "claude",
	standaloneModel: "sonnet",
	standaloneEffort: "high",
	standalonePermissionMode: "readOnly",
	standaloneSandbox: "host",
};
const WIRE = {
	standalone_runner: "claude",
	standalone_model: "sonnet",
	standalone_effort: "high",
	standalone_permission_mode: "readOnly",
	standalone_sandbox: "host",
};
const NOTHING_ON_WIRE = {
	standalone_runner: null,
	standalone_model: null,
	standalone_effort: null,
	standalone_permission_mode: null,
	standalone_sandbox: null,
};

// ---- What a standalone step says about itself ----------------------------------

test("the facts are the agent, the model, the effort, the permissions and the sandbox", () => {
	assert.deepEqual(
		standaloneFacts({ kind: "standalone", ...OWN }).map((f) => [f.label, f.value, f.own]),
		[
			["Agent", "Claude", true],
			["Model", "sonnet", true],
			["Effort", "High", true],
			["Permissions", "Read-only", true],
			["Sandbox", "Local (host)", true],
		],
	);
});

test("a setting the step does not have reads `inherited`, whether it is null or absent", () => {
	for (const step of [{ kind: "standalone", ...INHERIT_ALL }, { kind: "standalone" }]) {
		assert.deepEqual(
			standaloneFacts(step).map((f) => [f.value, f.own]),
			[["inherited", false], ["inherited", false], ["inherited", false], ["inherited", false], ["inherited", false]],
		);
	}
	assert.equal(
		standaloneFactsLine(standaloneFacts({ kind: "standalone", standaloneModel: "opus" })),
		"Agent: inherited · Model: opus · Effort: inherited · Permissions: inherited · Sandbox: inherited",
	);
});

test("a value this dashboard has no words for is shown as it came", () => {
	const facts = standaloneFacts({
		kind: "standalone",
		standaloneRunner: "new-agent",
		standaloneEffort: "turbo",
		standalonePermissionMode: "bypassPermissions",
		standaloneSandbox: "vm",
	});
	assert.deepEqual(facts.map((f) => f.value), ["new-agent", "inherited", "turbo", "bypassPermissions", "vm"]);
});

test("no other kind of step has standalone facts", () => {
	for (const kind of ["task", "command", "context", undefined]) {
		assert.deepEqual(standaloneFacts({ kind, ...OWN }), [], String(kind));
	}
});

test("the settings of a step read the same from the API and from the wire", () => {
	assert.deepEqual(standaloneSettings({ ...OWN, description: "x" }), OWN, "nothing but the four");
	assert.deepEqual(standaloneSettings({}), INHERIT_ALL);
	assert.deepEqual(remoteStandaloneSettings({ ...WIRE, step_key: "step-1" }), OWN);
	assert.deepEqual(remoteStandaloneSettings({ standalone_model: "opus" }), { ...INHERIT_ALL, standaloneModel: "opus" });
});

// ---- The canvas ----------------------------------------------------------------

const canvasStep = (id, orderIndex, extra = {}) => ({
	id,
	kind: "task",
	orderIndex,
	description: id,
	status: "pending",
	acceptanceCriteria: null,
	useSubagent: true,
	maxRetries: 0,
	retryCount: 0,
	...extra,
});

test("the canvas draws no subagent box for a standalone step, whatever its data says", () => {
	for (const useSubagent of [false, true, undefined]) {
		const { nodes } = layoutWorkflow([canvasStep("a", 0), canvasStep("b", 1, { kind: "standalone", useSubagent })]);
		const boxes = nodes.filter((n) => n.kind === "subagent");
		assert.deepEqual(boxes.map((n) => n.stepId), ["a"], `useSubagent ${useSubagent}`);
	}
});

test("a standalone card is marked, and is neither inline nor delegated; the other cards are not marked", () => {
	const { nodes } = layoutWorkflow([
		canvasStep("ctx", 0, { kind: "context" }),
		canvasStep("agent", 1, { useSubagent: false }),
		canvasStep("alone", 2, { kind: "standalone", useSubagent: false }),
		canvasStep("cmd", 3, { kind: "command", pipelineId: "p" }),
	]);
	const card = (id) => nodes.find((n) => n.stepId === id && n.kind !== "subagent" && n.kind !== "judge");
	assert.equal(card("alone").standalone, true);
	assert.equal(card("alone").inline, false);
	assert.equal(card("alone").subagent, false);
	assert.equal(card("alone").command, null);
	assert.equal(card("agent").inline, true, "an agent step with the subagent off still says inline");
	for (const id of ["ctx", "agent", "cmd"]) assert.ok(!card(id).standalone, id);
});

test("a standalone step keeps its judge: everything but the subagent works as in an agent step", () => {
	const { nodes } = layoutWorkflow([
		canvasStep("alone", 0, { kind: "standalone", useSubagent: false, acceptanceCriteria: "it works", maxRetries: 2 }),
	]);
	assert.deepEqual(nodes.map((n) => n.kind).sort(), ["judge", "step"]);
});

test("the canvas card marks a standalone step, shows the four settings, and the legend explains the frame", () => {
	const src = read("../ui/src/components/WorkflowCanvas.tsx");
	assert.match(src, /s\.kind === "standalone" \? \[\[s\.stepId, standaloneFacts\(s\)\] as const\] : \[\]/);
	assert.match(src, /"data-canvas-standalone": ""/);
	assert.match(src, /<StandaloneMark \/>\s+Standalone\s+<\/span>/);
	assert.match(src, /data-canvas-facts/);
	assert.match(src, /standalone\.map\(\(fact\) =>/);
	assert.match(src, /standaloneFactsLine\(standalone\)/, "the whole text is in the tooltip");
	assert.match(src, /standaloneByStep\.size > 0 \? STANDALONE_LEGEND : null/);
	assert.match(src, /wf-swatch--standalone/);
});

// ---- The step list and the timeline ----------------------------------------------

test("the step list marks a standalone step and lists its settings, and never says subagent or inline for it", () => {
	const src = read("../ui/src/components/StepCanvas.tsx");
	assert.match(src, /const standalone = step\.kind === "standalone";/);
	assert.match(src, /const delegated = !isContext && !command && !standalone && /);
	assert.match(src, /const inline = !isContext && !command && !standalone && /);
	assert.match(src, /\{standalone \? <StandaloneBadge \/> : null\}/);
	assert.match(src, /\{standalone \? <StandaloneFacts step=\{step\}/);
	// The block the badge is in also opens for a step that has nothing else to say.
	assert.match(src, /command \|\|\s+standalone \|\|\s+recovery \|\|/);
});

test("the timeline of a standalone step says it is one", () => {
	assert.match(read("../ui/src/components/StepCanvas.tsx"), /<StepTimeline notes=\{step\.notes\} standalone=\{standalone\} \/>/);
	assert.match(read("../ui/src/components/StepTimeline.tsx"), /\{standalone \? <StandaloneBadge \/> : null\}/);
});

test("the events feed says which usage and conversation are a standalone step's, and which steps of a plan are", () => {
	const usage = { step_id: "s2", session_id: "x", input_tokens: 1000, output_tokens: 10 };
	const apart = summarizeEvent("usage.snapshot", { ...usage, standalone: true });
	assert.equal(apart.headline, "Standalone step · in 1.0k · out 10");
	assert.ok(!apart.facts.some((f) => /standalone/i.test(f.label)), "said once");
	assert.equal(summarizeEvent("usage.snapshot", usage).headline, "in 1.0k · out 10");
	assert.match(
		summarizeEvent("conversation.snapshot", { turns: 2, step_id: "s2", standalone: true }).headline,
		/^Standalone step · 2 turns/,
	);
	assert.match(summarizeEvent("conversation.snapshot", { turns: 2 }).headline, /^2 turns/);
	const { plan } = summarizeEvent("workflow.plan", {
		name: "wf",
		steps: [
			{ step_id: "a", order_index: 0, description: "one", kind: "standalone", use_subagent: true },
			{ step_id: "b", order_index: 1, description: "two", kind: "task", use_subagent: true },
		],
	});
	assert.deepEqual(plan.steps.map((s) => s.note), ["standalone", "subagent"]);
});

// ---- Usage -----------------------------------------------------------------------

test("the main conversation's totals leave the standalone sessions out", () => {
	assert.deepEqual(sessionTotals([]), { inputTokens: 0, outputTokens: 0 });
	assert.deepEqual(
		sessionTotals([{ inputTokens: 100, outputTokens: 5 }, { inputTokens: 20, outputTokens: 1 }]),
		{ inputTokens: 120, outputTokens: 6 },
	);
});

test("a standalone session is headed by its step, or says the step is gone", () => {
	const steps = [
		{ stepId: "a", orderIndex: 0, description: "Plan" },
		{ stepId: "b", orderIndex: 1, description: "Check it" },
		{ stepId: "c", orderIndex: null, description: null },
	];
	assert.deepEqual(standaloneSessionStep(steps, "b"), { label: "Step 2", description: "Check it" });
	assert.deepEqual(standaloneSessionStep(steps, "c"), { label: "Standalone step", description: null });
	for (const gone of ["removed", null]) {
		assert.deepEqual(standaloneSessionStep(steps, gone), { label: "A step no longer in the plan", description: null });
	}
});

test("the workflow detail's context meter is the main conversation's, with the standalone sessions apart", () => {
	const src = read("../ui/src/components/WorkflowDetail.tsx");
	assert.match(src, /const sessions = usage\?\.sessions \?\? \[\];/);
	assert.match(src, /const standaloneSessions = usage\?\.standaloneSessions \?\? \[\];/, "an older server sends none");
	// The main meters come only from `sessions`, and so does their "in total" line.
	assert.match(src, /visibleSessions\s*=\s*showAllUsageSessions \|\| sessions\.length <= 1 \? sessions : sessions\.slice\(0, 1\)/);
	assert.match(src, /in \$\{compactNumber\(mainTotals\.inputTokens\)\} · out \$\{compactNumber\(mainTotals\.outputTokens\)\} in total/);
	const main = src.slice(src.indexOf("data-main-usage"), src.indexOf("data-standalone-usage"));
	const apart = src.slice(src.indexOf("data-standalone-usage"));
	assert.match(main, /visibleSessions\.map/);
	assert.doesNotMatch(main, /standaloneSessions\.map|usage\.inputTokens/);
	assert.match(apart, /standaloneSessions\.map/);
	assert.match(apart, /standaloneSessionStep\(detail\.steps, u\.stepId\)/);
	assert.match(apart, /standalone steps included: in \$\{compactNumber\(usage\.inputTokens\)\}/);
});

// ---- The pickers: only what is always safe ------------------------------------------

const values = (choices) => choices.map((c) => c.value);

test("only inherited, read-only and plan permissions and inherited and docker sandbox are offered", () => {
	// Inherited is the blank option every picker starts with.
	assert.deepEqual(permissionChoices(null), [
		{ value: "readOnly", label: "Read-only" },
		{ value: "plan", label: "Plan" },
	]);
	assert.deepEqual(sandboxChoices(null), [{ value: "docker", label: "Docker" }]);
	assert.deepEqual(values(permissionChoices("plan")), ["readOnly", "plan"], "no repeated option for a stored safe value");
	const src = read("../ui/src/components/StandaloneStepFields.tsx");
	assert.equal(src.match(/<option value="">Inherited<\/option>/g)?.length, 1);
	assert.match(src, /placeholder="Inherited"/, "and the model's blank means the same");
	assert.match(src, /permissionChoices\(value\.standalonePermissionMode\)/);
	assert.match(src, /sandboxChoices\(value\.standaloneSandbox\)/);
	assert.match(src, /data-standalone-safe-hint/, "with the reason in a short hint");
});

test("a value that came from a hub is shown and kept as an option of its own", () => {
	assert.deepEqual(values(permissionChoices("bypassPermissions")), ["readOnly", "plan", "bypassPermissions"]);
	assert.equal(permissionChoices("bypassPermissions").at(-1).label, "bypassPermissions (kept)");
	assert.deepEqual(values(sandboxChoices("host")), ["docker", "host"]);
	assert.deepEqual(values(runnerChoices(["claude"], "cursor")), ["claude", "cursor"]);
	assert.equal(hasHubOnlySettings({ ...INHERIT_ALL, standalonePermissionMode: "acceptEdits" }), true);
	assert.equal(hasHubOnlySettings({ ...INHERIT_ALL, standaloneSandbox: "host" }), true);
	assert.equal(hasHubOnlySettings({ ...INHERIT_ALL, standalonePermissionMode: "plan", standaloneSandbox: "docker" }), false);
	assert.equal(hasHubOnlySettings(INHERIT_ALL), false);
	// Changing another setting leaves it alone.
	const stored = { ...INHERIT_ALL, standalonePermissionMode: "bypassPermissions", standaloneSandbox: "host" };
	assert.deepEqual(withStandaloneSetting(stored, "standaloneModel", "opus"), { ...stored, standaloneModel: "opus" });
});

test("the agents offered are the hub's, and the models it is known to run are suggested", () => {
	assert.deepEqual(runnerChoices(["claude", "free-code"], null), [
		{ value: "claude", label: "Claude" },
		{ value: "free-code", label: "Free Code" },
	]);
	assert.deepEqual([...ALL_RUNNERS].sort(), ["claude", "codex", "copilot", "cursor", "free-code"], "a template has no hub to ask");
	assert.deepEqual(suggestedModels(["sonnet", null, "haiku", undefined, "sonnet", ""]), ["haiku", "sonnet"]);
});

test("a blank setting is inherited, and changing the agent puts the model back to inherited", () => {
	assert.deepEqual(withStandaloneSetting(OWN, "standaloneSandbox", ""), { ...OWN, standaloneSandbox: null });
	assert.deepEqual(withStandaloneSetting(OWN, "standaloneModel", "  "), { ...OWN, standaloneModel: null });
	assert.deepEqual(withStandaloneSetting(OWN, "standaloneModel", " opus "), { ...OWN, standaloneModel: "opus" });
	assert.deepEqual(withStandaloneSetting(OWN, "standaloneRunner", "cursor"), {
		...OWN,
		standaloneRunner: "cursor",
		standaloneModel: null,
		standaloneEffort: null,
	});
	assert.deepEqual(withStandaloneSetting(OWN, "standaloneRunner", "claude"), OWN, "the same agent keeps it");
});

// ---- Hubs that do not run them ---------------------------------------------------

test("a hub runs standalone steps only when it says so", () => {
	const client = (capabilities) => ({ capabilities });
	assert.equal(standaloneUnsupportedReason(client({ step_kinds: ["task", "command", "standalone"] })), null);
	for (const capabilities of [{ step_kinds: ["task"] }, { step_kinds: [] }, {}, null]) {
		assert.match(standaloneUnsupportedReason(client(capabilities)), /does not run standalone steps yet — update it/);
	}
	// A client that is offline is not known here: the server answers for it.
	assert.equal(standaloneUnsupportedReason(null), null);
});

test("a template with a standalone step is explained before it is sent to a hub that can't run it", () => {
	const old = { capabilities: { step_kinds: [] } };
	const current = { capabilities: { step_kinds: ["standalone"] } };
	const withOne = { name: "Review", steps: [{}, { kind: "standalone" }] };
	assert.match(templateUnsupportedReason(withOne, old), /^“Review” has a standalone step, and this client's Target hub does not/);
	assert.equal(templateUnsupportedReason(withOne, current), null);
	assert.equal(templateUnsupportedReason({ name: "Plain", steps: [{}, { kind: "command" }] }, old), null);
	assert.equal(templateUnsupportedReason(undefined, old), null, "no template chosen");
});

test("a command the server refuses shows its reason, not only its status", () => {
	const src = read("../ui/src/api/sync.ts");
	const fn = src.slice(src.indexOf("export async function enqueueRemoteCommand"));
	assert.match(fn.slice(0, fn.indexOf("\n}\n")), /if \(!res\.ok\) return \{ ok: false, errors: syncApiErrors\(res, data\) \};/);
});

// ---- Remote steps ----------------------------------------------------------------

const form = (extra) => ({ kind: "task", useSubagent: true, standalone: INHERIT_ALL, ...extra });

test("a new standalone step names its kind and its four settings, and never a subagent", () => {
	assert.deepEqual(remoteStepKindPayload(form({ kind: "standalone", standalone: { ...INHERIT_ALL, standaloneModel: "sonnet" } }), null), {
		kind: "standalone",
		use_subagent: false,
		...NOTHING_ON_WIRE,
		standalone_model: "sonnet",
	});
	assert.deepEqual(remoteStepKindPayload(form({ kind: "standalone", standalone: OWN }), null), {
		kind: "standalone",
		use_subagent: false,
		...WIRE,
	});
});

test("an edit sends only the settings that changed, null for one put back to inherited", () => {
	const stored = { kind: "standalone", ...WIRE };
	assert.deepEqual(remoteStepKindPayload(form({ kind: "standalone", standalone: OWN }), stored), { use_subagent: false });
	assert.deepEqual(
		remoteStepKindPayload(
			form({ kind: "standalone", standalone: { ...OWN, standaloneModel: "opus", standalonePermissionMode: null } }),
			stored,
		),
		{ use_subagent: false, standalone_model: "opus", standalone_permission_mode: null },
	);
});

test("changing a step's kind sends the new one, and never a standalone setting with another kind", () => {
	const standalone = { kind: "standalone", ...WIRE };
	assert.deepEqual(remoteStepKindPayload(form({ standalone: OWN }), standalone), { kind: "task", use_subagent: true });
	assert.deepEqual(remoteStepKindPayload(form({ kind: "standalone" }), { kind: "task" }), {
		kind: "standalone",
		use_subagent: false,
		...NOTHING_ON_WIRE,
	});
	// The steps of before: their payload is what it was.
	assert.deepEqual(remoteStepKindPayload(form({ useSubagent: false }), null), { use_subagent: false });
	assert.deepEqual(remoteStepKindPayload(form({}), { kind: "task" }), { use_subagent: true });
	assert.deepEqual(remoteStepKindPayload(form({}), {}), { use_subagent: true }, "an older server names no kind");
	assert.deepEqual(remoteStepKindPayload(form({ kind: "command" }), { kind: "command" }), { use_subagent: true });
});

test("the remote step form creates and edits a standalone step, without the subagent switch", () => {
	const src = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	const editor = src.slice(src.indexOf("function StepEditorForm("));
	assert.match(editor, /<Field label="Step type" hint=\{kindHint\}>/);
	assert.match(editor, /<option value="task">Agent step<\/option>/);
	assert.match(editor, /\{standalone \? \(\s+<StandaloneStepFields/);
	assert.match(editor, /\{standalone \? null : \(\s+<Field\s+label="Use subagent"/);
	assert.match(editor, /runners=\{runners\}/);
	assert.match(editor, /models=\{models\}/);
	// The hub that can't run it: the option is off, and the hint says why.
	assert.match(editor, /<option value="standalone" disabled=\{standaloneReason !== null && stored\?\.kind !== "standalone"\}>/);
	assert.match(editor, /`Standalone steps can't be used here: \$\{standaloneReason\}`/);
	// Both forms, add and edit, are told about the hub.
	assert.equal(src.match(/standaloneReason=\{standaloneReason\}/g)?.length, 2);
	assert.equal(src.match(/runners=\{standaloneRunners\}/g)?.length, 2);
	assert.match(src, /standaloneRunners = \(selectedClient\?\.capabilities\?\.runners \?\? \[\]\)\.filter\(\(r\) => r\.installed\)/);
	assert.match(src, /\.\.\.remoteStepKindPayload\(form, stored\),/);
	// Opening the editor brings the step's own kind and settings.
	assert.match(src, /kind: step\.kind \?\? "task",\s+standalone: step\.kind === "standalone" \? remoteStandaloneSettings\(step\) : INHERIT_ALL,/);
});

test("a refused step keeps its form open and says why in it", () => {
	const src = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(src, /if \(!\(await runCommand\("step\.add", buildStepPayload\(stepKey, stepForm, null\)\)\)\) return;/);
	assert.match(src, /if \(!\(await runCommand\("step\.edit", buildStepPayload\(step\.step_key, form, step\)\)\)\) return;/);
	assert.match(src, /\{error \? \(\s+<p className="msg msg--error" role="alert">/);
});

test("the remote plan marks a standalone step and its settings, in its list and in its preview", () => {
	const src = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(src, /s\.kind === "standalone" \? \{ kind: "standalone" as const, \.\.\.remoteStandaloneSettings\(s\) \}/);
	assert.match(src, /\{step\.kind === "standalone" \? <StandaloneBadge \/> : null\}/);
	assert.match(src, /<StandaloneFacts step=\{\{ kind: "standalone", \.\.\.remoteStandaloneSettings\(step\) \}\}/);
	assert.match(src, /step\.use_subagent && step\.kind !== "standalone" \? <span[^>]*>subagent</);
});

test("a template the hub can't run is refused before it is sent, at create and at append", () => {
	const src = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	assert.match(src, /createTemplateReason !== null/);
	assert.match(src, /const templateError = createTemplateReason \?\? /);
	assert.match(src, /disabled=\{busy \|\| !appendTemplateId \|\| appendTemplateReason !== null\}/);
	assert.match(src, /appendTemplateReason \? \{ error: appendTemplateReason \}/);
});

// ---- The template editor -------------------------------------------------------------

test("changing a template step's type leaves behind what only the other type has", () => {
	assert.deepEqual(templateKindPatch("standalone"), {
		...INHERIT_ALL,
		kind: "standalone",
		useSubagent: false,
		onSuccessTask: null,
		onFailureTask: null,
	});
	assert.deepEqual(templateKindPatch("task"), {
		...INHERIT_ALL,
		kind: "task",
		useSubagent: true,
		onSuccessTask: null,
		onFailureTask: null,
	});
	assert.deepEqual(templateKindPatch("command"), {
		...INHERIT_ALL,
		kind: "command",
		useSubagent: false,
		acceptanceCriteria: null,
	});
});

test("the template editor creates and edits standalone steps, and saves their four settings", () => {
	const src = read("../ui/src/components/TemplatesPanel.tsx");
	for (const kind of ["task", "command", "standalone"]) assert.match(src, new RegExp(`<option value="${kind}">`));
	assert.match(src, /value=\{step\.kind \?\? "task"\}/, "the type shown is the step's");
	assert.match(src, /\{step\.kind === "standalone" \? \(\s+<StandaloneStepFields\s+value=\{standaloneSettings\(step\)\}/);
	assert.match(src, /onChange=\{\(next\) => updateStep\(index, next\)\}/);
	// No subagent switch, and the settings travel with no other kind.
	assert.match(src, /\{step\.kind === "command" \|\| step\.kind === "standalone" \? null : \(\s+<label className="sync-toggle">/);
	assert.match(
		src,
		/if \(step\.kind === "standalone"\) \{\s+return \{ \.\.\.agentStep, kind: "standalone", useSubagent: false, \.\.\.standaloneSettings\(step\) \};/,
	);
	assert.equal(src.match(/\.\.\.standaloneSettings\(step\)/g)?.length, 1);
});

// ---- Types and looks -----------------------------------------------------------------

test("the API types include the new kind and its fields", () => {
	const src = read("../ui/src/api/types.ts");
	assert.match(src, /kind\?: "context" \| "task" \| "command" \| "standalone";/, "reported steps");
	assert.equal(src.match(/kind\?: "task" \| "command" \| "standalone";/g)?.length, 2, "remote steps and template steps");
	for (const field of Object.keys(OWN)) assert.match(src, new RegExp(`\\t${field}: string \\| null;`));
	for (const field of Object.keys(WIRE)) assert.match(src, new RegExp(`\\t${field}: string \\| null;`));
	assert.match(src, /interface WorkflowStep extends Partial<StandaloneSettings>/);
	assert.match(src, /interface TemplateStep extends Partial<StandaloneSettings>/);
	assert.match(src, /interface SyncRemoteStepRow extends Partial<StandaloneWireSettings>/);
	assert.match(src, /standaloneSessions\?: StandaloneUsageSession\[\];/);
	assert.match(src, /step_kinds\?: string\[\];/);
});

test("the styles every standalone class names exist, and the fields stack on a phone", () => {
	const css = read("../ui/src/styles/global.css");
	for (const name of [
		"badge--standalone",
		"step-card--standalone",
		"step-card__standalone",
		"standalone-facts",
		"standalone-inherited",
		"sync-step-plan__standalone",
		"wf-card--standalone",
		"wf-card-standalone",
		"wf-card-facts",
		"wf-card-fact",
		"wf-swatch--standalone",
		"standalone-fields",
		"standalone-fields__grid",
		"usage-standalone",
	]) {
		assert.ok(css.includes(`.${name} {`), name);
	}
	for (const token of ["50", "200", "500", "700"]) assert.ok(css.includes(`--standalone-${token}: #`), token);
	assert.match(css, /@media \(max-width: 640px\) \{\s+\.standalone-fields__grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
});

test("nothing in the cards and the editors is cut or out of line", () => {
	const css = read("../ui/src/styles/global.css");
	// A description box taller than its clamped lines would paint a sliver of the next line.
	assert.match(css, /\.wf-card-body \{[^}]*align-self: start; max-height: 100%;[^}]*\}/);
	// A hint that wraps must not push its neighbour's field down.
	assert.match(css, /\.sync-step-form__grid > \.field, \.sync-step-form__grid > \.catalog-field \{ align-self: start; \}/);
	// The detail embedded in the Remote control tab keeps the headings' space.
	assert.match(css, /\.wf-detail h3, \.wf-embed h3 \{/);
	assert.match(read("../ui/src/components/RemoteWorkflowsPanel.tsx"), /className="wf-embed"/);
	// Option labels short enough for a picker on a phone, in the template editor too.
	assert.match(read("../ui/src/components/TemplatesPanel.tsx"), /<option value="standalone">Standalone step<\/option>/);
	assert.equal(sandboxChoices("host").at(-1).label, "Local (host) (kept)");
});

test("another remote workflow never opens with the step editor of the one before", () => {
	// Step keys repeat between workflows: an editor left open would offer, and save, one workflow's step
	// (its text, and settings only its own hub could give it) on another's.
	const src = read("../ui/src/components/RemoteWorkflowsPanel.tsx");
	const effect = src.slice(src.indexOf("What was being written belongs to the workflow left behind"));
	const body = effect.slice(0, effect.indexOf("}, [selectedId]);"));
	for (const reset of ["setAddOpen(false)", "setEditingKey(null)", "setStepForm(EMPTY_STEP)", 'setContextDraft("")', "setErrors([])"]) {
		assert.ok(body.includes(reset), reset);
	}
});
