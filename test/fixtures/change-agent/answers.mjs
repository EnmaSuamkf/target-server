/**
 * What the server answers for the change-agent fixture (test/fixtures/change-agent/main-written.db): the
 * workflow list, every detail, the estimates, the stats, the remote workflows and the agent filters. The
 * upgrade test compares this with main-answers.json, which the code of main wrote from the same database.
 * Plain data only: nothing here depends on the code under test beyond the db.mjs functions it calls.
 */
export const FILTER_AGENTS = ["claude-code", "codex", "free-code", "gemini-cli"];

/**
 * The answers without each usage session's `agent`. That key is new in this change (contract S3): main
 * did not report it, so main-answers.json has none. The server tests check it on the same database.
 */
export function withoutSessionAgents(answers) {
	const strip = (d) => {
		if (!d?.usage) return d;
		const usage = { ...d.usage };
		for (const key of ["sessions", "standaloneSessions"]) {
			if (Array.isArray(usage[key])) usage[key] = usage[key].map(({ agent: _agent, ...s }) => s);
		}
		return { ...d, usage };
	};
	return { ...answers, details: Object.fromEntries(Object.entries(answers.details).map(([id, d]) => [id, strip(d)])) };
}

export function answersOf(db) {
	const { workflows } = db.listWorkflows({ limit: 1000 });
	return JSON.parse(
		JSON.stringify({
			workflows,
			details: Object.fromEntries(workflows.map((w) => [w.workflowId, db.workflowDetail(w.workflowId)])),
			estimates: db.estimateHistory(),
			stats: db.stats(),
			remote: db.listRemoteWorkflows(),
			agentFilters: Object.fromEntries(
				FILTER_AGENTS.map((agent) => [agent, db.listWorkflows({ limit: 1000, agent }).workflows.map((w) => w.workflowId).sort()]),
			),
		}),
	);
}
