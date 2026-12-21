/**
 * Which workflow statuses are a run still in progress. Pure, so the rule can be
 * tested without a DOM.
 *
 * `recovering` is active: a step with "Recover on failure" failed for good and a
 * recovery agent is rewriting the plan; it will relaunch the workflow or give up
 * (the hub's docs/failure-recovery.md). Nothing is final yet.
 *
 * `quota_wait` is active too: a launch is deferred until the account's quota allows
 * it, and the run resumes by itself (or on a recheck). It is not working, though.
 */

/** Statuses of a run that is still going: the hub is working, or waiting on someone. */
export const ACTIVE_WORKFLOW_STATUSES: readonly string[] = ["running", "recovering", "waiting", "paused", "quota_wait"];

/** Whether a workflow status is an active (non-final) run. */
export function isActiveWorkflowStatus(status: string | null | undefined): boolean {
	return typeof status === "string" && ACTIVE_WORKFLOW_STATUSES.includes(status);
}

/** Active and the engine (or an agent) is at work right now: the progress bar and the badge dot animate. */
export function isWorkingWorkflowStatus(status: string | null | undefined): boolean {
	return status === "running" || status === "recovering";
}

/** The text a status badge shows: `quota_wait` reads "Quota wait"; any other status reads as it is. */
export function workflowStatusLabel(status: string | null | undefined): string {
	if (status === "quota_wait") return "Quota wait";
	return status ?? "unknown";
}
