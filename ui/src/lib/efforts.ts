/**
 * How much an agent reasons: the levels each agent takes, and the words for them.
 * The same table as the server's efforts.mjs (test/agent-effort-ui.test.mjs
 * compares the two), so the pickers offer what the server and the hub accept.
 *
 * An agent with no levels of its own (Cursor and free-code) takes its effort
 * inside the model id, which the operator adds as a custom model. Blank = the
 * agent's own default.
 */

export const EFFORT_LEVELS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	claude: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
	codex: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
	copilot: Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
	cursor: Object.freeze([]),
	"free-code": Object.freeze([]),
});

/** Every level any agent takes, in order: what the hub checks when no agent is chosen. */
export const ALL_EFFORT_LEVELS: readonly string[] = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

const EFFORT_LABELS: Readonly<Record<string, string>> = {
	none: "None",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

/** A level's words; a level this dashboard has no words for is shown as it came. */
export function effortLabel(level: string): string {
	return EFFORT_LABELS[level] ?? level;
}

/**
 * The levels offered for an agent: its own list; every level when no agent is chosen
 * (null); and none for an agent this dashboard does not know.
 */
export function effortLevels(runner: string | null): readonly string[] {
	if (runner === null) return ALL_EFFORT_LEVELS;
	return EFFORT_LEVELS[runner] ?? [];
}

/** Whether an agent takes its effort in the model id: a known agent with no levels of its own. */
export function effortInModelId(runner: string | null): boolean {
	return runner !== null && EFFORT_LEVELS[runner]?.length === 0;
}
