/**
 * Pure rules behind the Failure recovery displays and controls: the step's
 * recovery marker, its details, the workflow's recovery model, and the
 * "Max recoveries" field. The same rules as the hub's ui/src/lib/recovery.ts, so
 * both dashboards say the same thing. Kept out of the components so node:test
 * can load them without a DOM.
 */

/** The recovery fields of a step, as the dashboard API returns them (all optional for an older server). */
export interface StepRecoveryFields {
	recoverOnFailure?: boolean | undefined;
	maxRecoveries?: number | undefined;
	recoveryCount?: number | undefined;
}

/** The step default budget: one recovery. */
export const DEFAULT_MAX_RECOVERIES = 1;

/** The "Max recoveries" text as the integer the hub accepts (≥ 0); blank or invalid falls back to 1, the default. */
export function parseMaxRecoveries(text: string): number {
	const trimmed = text.trim();
	if (trimmed === "") return DEFAULT_MAX_RECOVERIES;
	const n = Number(trimmed);
	if (!Number.isFinite(n)) return DEFAULT_MAX_RECOVERIES;
	return Math.max(0, Math.floor(n));
}

/**
 * The recovery marker's text: "Recovery" while the toggle is on and nothing was
 * used, "Recovery 1/1" once a recovery ran (shown even if the toggle was turned
 * off since, so the used budget stays visible), null otherwise.
 */
export function recoveryMarkerLabel(step: StepRecoveryFields): string | null {
	const used = step.recoveryCount ?? 0;
	const max = step.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
	if (!step.recoverOnFailure && used === 0) return null;
	return used > 0 ? `Recovery ${used}/${max}` : "Recovery";
}

/** The marker's tooltip. */
export function recoveryMarkerTitle(step: StepRecoveryFields): string {
	const used = step.recoveryCount ?? 0;
	const max = step.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
	return step.recoverOnFailure
		? `Recover on failure is on: if this step fails for good, an agent fixes the plan and relaunches the workflow (${used} of ${max} used).`
		: `Recover on failure is off now; ${used} of ${max} recoveries were used.`;
}

/** The step details' lines: Recover on failure, Max recoveries, and the count ("Recovery 1/2"). */
export function recoveryDetails(step: StepRecoveryFields): { label: string; value: string }[] {
	const used = step.recoveryCount ?? 0;
	const max = step.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
	return [
		{ label: "Recover on failure", value: step.recoverOnFailure ? "on" : "off" },
		{ label: "Max recoveries", value: String(max) },
		{ label: "Recoveries used", value: `Recovery ${used}/${max}` },
	];
}

/** The workflow's recovery model as the detail shows it: the model, or "CLI default" when none is set. */
export function recoveryModelLabel(model: string | null | undefined): string {
	return typeof model === "string" && model.trim() !== "" ? model.trim() : "CLI default";
}

/**
 * The workflow's Failure recovery agent as the detail shows it: the agent's id, or "Workflow's
 * agent" when none is set (null: the workflow's own agent runs its recoveries too).
 */
export function recoveryAgentLabel(agent: string | null | undefined): string {
	return typeof agent === "string" && agent.trim() !== "" ? agent.trim() : "Workflow's agent";
}

/**
 * The workflow's recovery effort as the detail shows it: the level as the hub sent it
 * (an unknown one too, unchanged), or "CLI default" when none is set.
 */
export function recoveryEffortLabel(effort: string | null | undefined): string {
	return typeof effort === "string" && effort.trim() !== "" ? effort.trim() : "CLI default";
}

/**
 * A note the hub's Failure recovery left on a step: "Recovery: <field>: <before>
 * → <after>" for each plan change, and "Recovery gave up: <reason>". Shown with
 * the recovery violet so the before → after reads as the recovery's own record.
 */
export function isRecoveryNote(content: string | null | undefined): boolean {
	return typeof content === "string" && /^Recovery( gave up)?:/.test(content.trim());
}

/**
 * The step a running Failure recovery is working on: while the workflow is
 * `recovering`, the failed step that has the toggle on (else the first failed
 * step). Null otherwise. The step itself stays `failed`; only its canvas card
 * reads `recovering` (the hub's canvas does the same).
 */
export function recoveringStepId(
	steps: readonly { stepId: string; status: string; recoverOnFailure?: boolean | undefined }[],
	workflowStatus: string | null | undefined,
): string | null {
	if (workflowStatus !== "recovering") return null;
	const failed = steps.filter((s) => s.status === "failed");
	return (failed.find((s) => s.recoverOnFailure === true) ?? failed[0])?.stepId ?? null;
}
