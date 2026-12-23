/**
 * Effort levels: how much an agent reasons. Each runner has its own list, held here
 * once (the hub's `GET /api/runners` and the bridge's table hold the same ones).
 *
 * A runner with an empty list takes no effort flag at all: Cursor and free-code take
 * the effort inside the model id (`claude-opus-4-8[effort=high]`), so the operator
 * adds that id as a custom model. Blank or null effort = the CLI's own default.
 */

export const EFFORT_LEVELS = Object.freeze({
	claude: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
	codex: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
	copilot: Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
	cursor: Object.freeze([]),
	"free-code": Object.freeze([]),
});

/** Every level any runner takes, in the order the levels are listed (for messages). */
const LEVEL_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export const ALL_EFFORT_LEVELS = Object.freeze(LEVEL_ORDER.filter((level) => Object.values(EFFORT_LEVELS).some((list) => list.includes(level))));

/** The levels of one runner, as a new array. An unknown runner, or one without levels: []. */
export function runnerEfforts(runner) {
	return [...(EFFORT_LEVELS[runner] ?? [])];
}

/**
 * Why `effort` can never be right for `runner`, as a message that starts with a word
 * (not a quote: the error text strips a leading quoted name), or null when it can.
 * A null runner means the step or workflow runs an agent the request does not name,
 * so the level need only be one that some runner has.
 */
export function effortProblem(runner, effort) {
	if (effort == null || effort === "") return null;
	const known = typeof runner === "string" && Object.hasOwn(EFFORT_LEVELS, runner);
	if (!known) {
		return ALL_EFFORT_LEVELS.includes(effort)
			? null
			: `unknown effort level "${effort}" (the levels are: ${ALL_EFFORT_LEVELS.join(", ")})`;
	}
	const levels = EFFORT_LEVELS[runner];
	if (levels.length === 0) {
		return `${runner} takes no effort level: its effort goes in the model id, so add the model as a custom model`;
	}
	if (levels.includes(effort)) return null;
	if (!ALL_EFFORT_LEVELS.includes(effort)) {
		return `unknown effort level "${effort}" (${runner}'s levels are: ${levels.join(", ")})`;
	}
	return `effort level "${effort}" is not a level of ${runner} (its levels are: ${levels.join(", ")})`;
}
