/**
 * The rules and the words behind standalone steps: a step that runs OUTSIDE its
 * workflow's conversation, in a session of its own, with the agent, model,
 * permissions and sandbox it was given (the hub's docs/standalone-steps.md).
 * The same words as the hub's ui/src/lib/standalone.ts, so both dashboards say
 * the same thing. Kept out of the components so node:test can load it without a
 * DOM.
 */
import type {
	StandaloneSettings,
	StandaloneWireSettings,
	SyncClientRow,
	SyncRemoteStepRow,
	TemplateStep,
} from "../api/types.ts";
import { effortInModelId, effortLabel, effortLevels } from "./efforts.ts";

/** What a standalone step does, for whoever is about to create or edit one. */
export const STANDALONE_HELP =
	"This step runs outside the main conversation, in one of its own, with the agent you choose here. It doesn't see the chat history, so write everything it needs in the task. Its output is handed to the next agent step.";

/** The same in one line, for a tooltip. */
export const STANDALONE_TITLE =
	"Runs outside the main conversation, with its own agent. Its output is handed to the next agent step.";

/** A step that sets nothing of its own: it runs with everything its workflow runs with. */
export const INHERIT_ALL: StandaloneSettings = {
	standaloneRunner: null,
	standaloneModel: null,
	standaloneEffort: null,
	standalonePermissionMode: null,
	standaloneSandbox: null,
};

/** Each setting's name here and on the wire. */
const FIELDS = [
	["standaloneRunner", "standalone_runner"],
	["standaloneModel", "standalone_model"],
	["standaloneEffort", "standalone_effort"],
	["standalonePermissionMode", "standalone_permission_mode"],
	["standaloneSandbox", "standalone_sandbox"],
] as const satisfies readonly (readonly [keyof StandaloneSettings, keyof StandaloneWireSettings])[];

/** The four settings of a step or a template step, as the pickers edit them. */
export function standaloneSettings(step: Partial<StandaloneSettings>): StandaloneSettings {
	const settings = { ...INHERIT_ALL };
	for (const [name] of FIELDS) settings[name] = step[name] ?? null;
	return settings;
}

/** The same, of a remote step. */
export function remoteStandaloneSettings(step: Partial<StandaloneWireSettings>): StandaloneSettings {
	const settings = { ...INHERIT_ALL };
	for (const [name, wire] of FIELDS) settings[name] = step[wire] ?? null;
	return settings;
}

// --- the words ---------------------------------------------------------------

const RUNNER_LABELS: Record<string, string> = {
	claude: "Claude",
	"free-code": "Free Code",
	copilot: "GitHub Copilot",
	codex: "OpenAI Codex",
	cursor: "Cursor",
};

/** The agents a template can name: there is no hub to ask which of them it has. */
export const ALL_RUNNERS: readonly string[] = Object.keys(RUNNER_LABELS);

const PERMISSION_LABELS: Record<string, string> = { readOnly: "Read-only", plan: "Plan" };

/** The same words the rest of this dashboard uses for where an agent runs. */
const SANDBOX_LABELS: Record<string, string> = { docker: "Docker", host: "Local (host)" };

export function runnerLabel(runner: string): string {
	return RUNNER_LABELS[runner] ?? runner;
}

export function permissionLabel(mode: string): string {
	return PERMISSION_LABELS[mode] ?? mode;
}

export function sandboxLabel(sandbox: string): string {
	return SANDBOX_LABELS[sandbox] ?? sandbox;
}

const INHERITED = "inherited";

export interface StandaloneFact {
	label: string;
	/** The label where there is little room, on a canvas card. */
	short: string;
	/** What the step sets, or "inherited". */
	value: string;
	/** The step sets it itself; otherwise it comes from the workflow. */
	own: boolean;
}

/** What a standalone step runs with, one fact per setting. Empty for a step of any other kind. */
export function standaloneFacts(step: { kind?: string | undefined } & Partial<StandaloneSettings>): StandaloneFact[] {
	if (step.kind !== "standalone") return [];
	const own = standaloneSettings(step);
	const fact = (label: string, short: string, value: string | null, say: (v: string) => string): StandaloneFact => ({
		label,
		short,
		value: value === null ? INHERITED : say(value),
		own: value !== null,
	});
	return [
		fact("Agent", "Agent", own.standaloneRunner, runnerLabel),
		fact("Model", "Model", own.standaloneModel, (model) => model),
		fact("Effort", "Effort", own.standaloneEffort, effortLabel),
		fact("Permissions", "Perms", own.standalonePermissionMode, permissionLabel),
		fact("Sandbox", "Sandbox", own.standaloneSandbox, sandboxLabel),
	];
}

/** The facts in one line, for a tooltip: "Agent: Claude · Model: inherited · …". */
export function standaloneFactsLine(facts: readonly StandaloneFact[]): string {
	return facts.map((f) => `${f.label}: ${f.value}`).join(" · ");
}

// --- the pickers -------------------------------------------------------------

/**
 * The only permission modes and sandbox that a step made from this server is
 * offered, besides inheriting. A step made here may never do more than its
 * workflow, and these never do; the hub refuses anything that would.
 */
export const SAFE_PERMISSION_MODES: readonly string[] = ["readOnly", "plan"];
export const SAFE_SANDBOXES: readonly string[] = ["docker"];

export interface StandaloneChoice {
	value: string;
	label: string;
}

/**
 * `values` as options, with the stored one kept when the list does not have it
 * (a permission mode set on the hub, an agent since uninstalled). Without it the
 * picker would show a setting the step does not have, and saving would lose it.
 */
function choices(values: readonly string[], stored: string | null, label: (v: string) => string): StandaloneChoice[] {
	const offered = values.map((value) => ({ value, label: label(value) }));
	if (stored === null || values.includes(stored)) return offered;
	return [...offered, { value: stored, label: `${label(stored)} (kept)` }];
}

export function runnerChoices(runners: readonly string[], stored: string | null): StandaloneChoice[] {
	return choices(runners, stored, runnerLabel);
}

export function permissionChoices(stored: string | null): StandaloneChoice[] {
	return choices(SAFE_PERMISSION_MODES, stored, permissionLabel);
}

export function sandboxChoices(stored: string | null): StandaloneChoice[] {
	return choices(SAFE_SANDBOXES, stored, sandboxLabel);
}

/** The levels an effort picker offers for `runner` (every level when none is chosen), with a stored one kept. */
export function effortChoices(runner: string | null, stored: string | null): StandaloneChoice[] {
	return choices(effortLevels(runner), stored, effortLabel);
}

/**
 * The hint under the effort picker, one line. An agent with no levels names where its
 * effort goes; with no agent chosen, it says what the hub checks.
 */
export function effortHint(runner: string | null): string {
	if (runner === null) {
		return "No agent chosen: every level any agent takes is offered, and the hub checks it against the agent the step runs with.";
	}
	if (effortInModelId(runner)) {
		return `${runnerLabel(runner)} has no effort levels: the effort goes in the model id, e.g. claude-opus-4-8[effort=high] (add it as a custom model).`;
	}
	return "Blank = inherited.";
}

/**
 * The models worth suggesting for a hub. It reports no list of them, so these
 * are the ones it is known to run: whatever its steps name and its sessions ran on.
 */
export function suggestedModels(known: readonly (string | null | undefined)[]): string[] {
	return [...new Set(known.filter((model): model is string => Boolean(model)))].sort();
}

/** Whether a setting is one this dashboard does not offer, so it can only have come from a hub. */
export function hasHubOnlySettings(settings: StandaloneSettings): boolean {
	const { standalonePermissionMode: mode, standaloneSandbox: sandbox } = settings;
	return (mode !== null && !SAFE_PERMISSION_MODES.includes(mode)) || (sandbox !== null && !SAFE_SANDBOXES.includes(sandbox));
}

/**
 * `settings` after one of them changed; blank = inherited. A model id belongs to
 * one agent, so changing the agent puts the model back to inherited; an effort level
 * the new agent does not have is cleared too.
 */
export function withStandaloneSetting(
	settings: StandaloneSettings,
	field: keyof StandaloneSettings,
	value: string,
): StandaloneSettings {
	const next: StandaloneSettings = { ...settings, [field]: value.trim() === "" ? null : value.trim() };
	if (field === "standaloneRunner" && next.standaloneRunner !== settings.standaloneRunner) {
		next.standaloneModel = null;
		// A level the new agent does not have is cleared; one it does have stays.
		if (next.standaloneEffort !== null && !effortLevels(next.standaloneRunner).includes(next.standaloneEffort)) {
			next.standaloneEffort = null;
		}
	}
	return next;
}

// --- hubs that don't run them --------------------------------------------------

/**
 * Why `client`'s hub can't be sent a standalone step, or null when it can. A
 * client that is not online is not known here: the server, which remembers what
 * its hub last said, then has the last word (409 `capability_unsupported`).
 */
export function standaloneUnsupportedReason(client: Pick<SyncClientRow, "capabilities"> | null): string | null {
	if (!client || client.capabilities?.step_kinds?.includes("standalone")) return null;
	return "this client's Target hub does not run standalone steps yet — update it to use them.";
}

/** The same for a template about to be sent to it: null when it has no standalone step. */
export function templateUnsupportedReason(
	template: { name: string; steps: readonly { kind?: string | undefined }[] } | null | undefined,
	client: Pick<SyncClientRow, "capabilities"> | null,
): string | null {
	if (!template?.steps.some((step) => step.kind === "standalone")) return null;
	const reason = standaloneUnsupportedReason(client);
	return reason ? `“${template.name}” has a standalone step, and ${reason}` : null;
}

// --- remote steps --------------------------------------------------------------

/**
 * The part of a `step.add` (`stored` null) or `step.edit` that says what kind of
 * step it is.
 *
 * An edit sends only the settings that changed: the hub keeps the ones it is not
 * sent, so a value set there is not written back. It names the kind only when
 * that changes, and the four settings never travel with another kind, because
 * the hub refuses them there.
 */
export function remoteStepKindPayload(
	form: { kind: "task" | "command" | "standalone"; useSubagent: boolean; standalone: StandaloneSettings },
	stored: (Pick<SyncRemoteStepRow, "kind"> & Partial<StandaloneWireSettings>) | null,
): Record<string, unknown> {
	const wasStandalone = stored?.kind === "standalone";
	if (form.kind !== "standalone") {
		return { ...(wasStandalone ? { kind: "task" } : {}), use_subagent: form.useSubagent };
	}
	const payload: Record<string, unknown> = { use_subagent: false };
	if (!wasStandalone) payload.kind = "standalone";
	const before = stored !== null && wasStandalone ? remoteStandaloneSettings(stored) : null;
	for (const [name, wire] of FIELDS) {
		if (before === null || before[name] !== form.standalone[name]) payload[wire] = form.standalone[name];
	}
	return payload;
}

// --- the template editor --------------------------------------------------------

/** What changes in a template step when its kind does: each kind leaves behind what only it has. */
export function templateKindPatch(kind: "task" | "command" | "standalone"): Partial<TemplateStep> {
	switch (kind) {
		case "command":
			// No agent runs, so there is nothing to judge or delegate.
			return { ...INHERIT_ALL, kind, useSubagent: false, acceptanceCriteria: null };
		case "standalone":
			return { ...INHERIT_ALL, kind, useSubagent: false, onSuccessTask: null, onFailureTask: null };
		case "task":
			return { ...INHERIT_ALL, kind, useSubagent: true, onSuccessTask: null, onFailureTask: null };
	}
}

// --- usage ----------------------------------------------------------------------

/** What some sessions add up to. The workflow's own totals also count the standalone ones. */
export function sessionTotals(sessions: readonly { inputTokens: number; outputTokens: number }[]): {
	inputTokens: number;
	outputTokens: number;
} {
	return sessions.reduce<{ inputTokens: number; outputTokens: number }>(
		(sum, s) => ({ inputTokens: sum.inputTokens + s.inputTokens, outputTokens: sum.outputTokens + s.outputTokens }),
		{ inputTokens: 0, outputTokens: 0 },
	);
}

/** Which step a standalone session belongs to, as its heading says it. */
export function standaloneSessionStep(
	steps: readonly { stepId: string; orderIndex: number | null; description: string | null }[],
	stepId: string | null,
): { label: string; description: string | null } {
	const step = steps.find((s) => s.stepId === stepId);
	if (!step) return { label: "A step no longer in the plan", description: null };
	return {
		label: step.orderIndex === null ? "Standalone step" : `Step ${step.orderIndex + 1}`,
		description: step.description,
	};
}
