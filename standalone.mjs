/**
 * Standalone steps: a step that the hub runs OUTSIDE its workflow's
 * conversation, in a session of its own and with its own agent, model,
 * permission mode and sandbox (the hub's docs/standalone-steps.md).
 *
 * This module holds what every layer has to agree on: the step kinds this server
 * knows, and the names of a standalone step's four settings. Each setting is a
 * string, or null for "inherited from the workflow".
 */

/** The kinds a step can have here. `task` is an agent step, and the kind of a step that names none. */
export const STEP_KINDS = Object.freeze(["task", "command", "standalone"]);

/** A kind this server does not have. A step without one (absent or null) is an agent step, as always. */
export function isUnknownStepKind(kind) {
	return kind != null && !STEP_KINDS.includes(kind);
}

export function unknownStepKindMessage(kind) {
	return `unknown step kind ${JSON.stringify(kind)} (this server has: ${STEP_KINDS.join(", ")})`;
}

/**
 * The standalone step's settings: the name in templates and in the dashboard API,
 * and the name on the wire (the plan, the remote commands, the events and the
 * database). The effort (efforts.mjs) is the last of them.
 */
export const STANDALONE_FIELDS = Object.freeze([
	["standaloneRunner", "standalone_runner"],
	["standaloneModel", "standalone_model"],
	["standalonePermissionMode", "standalone_permission_mode"],
	["standaloneSandbox", "standalone_sandbox"],
	["standaloneEffort", "standalone_effort"],
]);

/** Anything but a non-blank string is null: inherited. */
const setting = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

const map = (from, to, source) => Object.fromEntries(STANDALONE_FIELDS.map((names) => [names[to], setting(source[names[from]])]));

/** A standalone step's four settings, as templates and the dashboard API name them. */
export const standaloneSettings = (step) => map(0, 0, step);
/** The same, read from the names on the wire. */
export const standaloneSettingsFromWire = (source) => map(1, 0, source);
/** The same, under their names on the wire. */
export const standaloneSettingsToWire = (step) => map(0, 1, step);
