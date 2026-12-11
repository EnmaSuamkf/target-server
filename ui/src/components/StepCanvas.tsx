import type { WorkflowStep } from "../api/types.ts";
import { commandName, commandTitle } from "../lib/canvasLayout.ts";
import { formatDuration } from "../lib/format.ts";
import { recoveryDetails, recoveryMarkerLabel } from "../lib/recovery.ts";
import { retryListLabel } from "../lib/retryCountdown.ts";
import { RecoveryMarker, StatusBadge } from "./Badges.tsx";
import { StandaloneBadge, StandaloneFacts } from "./Standalone.tsx";
import { StepTimeline } from "./StepTimeline.tsx";

/**
 * Workflow steps as cards — the same read-only shape as the Target hub's step
 * list: description, meta badges, acceptance criteria, and sticky notes.
 */
export function StepCanvas({
	steps,
	planMode = false,
}: {
	steps: WorkflowStep[] | null;
	/** Structural preview only — no run-state badges or styling. */
	planMode?: boolean;
}) {
	if (!steps || steps.length === 0) return <div className="empty">No steps reported for this workflow yet.</div>;
	return (
		<ol className="step-list">
			{steps.map((s) => (
				<StepCard key={s.stepId} step={s} planMode={planMode} />
			))}
		</ol>
	);
}

function StepCard({ step, planMode }: { step: WorkflowStep; planMode: boolean }): React.JSX.Element {
	const isContext = step.kind === "context";
	const running = step.status === "running";
	const statusLabel = !running
		? (step.status ?? "pending")
		: step.phase === "judge"
			? "judging"
			: step.phase === "on_success"
				? "agent: on success"
				: step.phase === "on_failure"
					? "agent: on failure"
					: step.status;
	const command = step.kind === "command";
	const standalone = step.kind === "standalone";
	// A command step runs its pipeline and a standalone step its own session: neither is delegated to a
	// subagent nor done inline by the workflow's session.
	const delegated = !isContext && !command && !standalone && step.useSubagent !== false;
	const inline = !isContext && !command && !standalone && step.useSubagent === false;
	const maxRetries = step.maxRetries ?? 0;
	const retryCount = step.retryCount ?? 0;
	// A pending step with a retry time is waiting to run again: it keeps its status and shows the wait.
	const retryAt = step.status === "pending" && step.retryAt ? step.retryAt : null;
	// Failure recovery: the marker and the details show while the toggle is on, or once a recovery was used.
	const recovery = !isContext && recoveryMarkerLabel(step) !== null;
	const cardClass = [
		"step-card",
		standalone ? "step-card--standalone" : "",
		!planMode && step.status === "running" ? "step-card--running" : "",
		!planMode && step.status === "waiting" ? "step-card--waiting" : "",
		!planMode && retryAt !== null ? "step-card--retrying" : "",
	]
		.filter(Boolean)
		.join(" ");

	return (
		<li className={cardClass} data-step-id={step.stepId}>
			<div className="step-card__head">
				<span className="step-card__index">{isContext ? "ctx" : (step.orderIndex ?? 0) + 1}</span>
				<p className="step-card__desc">{step.description ?? "(no description reported)"}</p>
				{planMode ? null : retryAt !== null ? (
					<StatusBadge status="retrying" label={retryListLabel(retryAt, Date.now())} />
				) : (
					<StatusBadge status={statusLabel} />
				)}
			</div>

			{isContext ? (
				<p className="step-card__hint">Conversation context — delivered before every other step.</p>
			) : null}

			{(step.hasAcceptanceCriteria ||
				step.manualReview ||
				delegated ||
				inline ||
				command ||
				standalone ||
				recovery ||
				step.manualRun ||
				(step.durationMs != null && (step.status === "done" || step.status === "failed"))) && (
				<div className="step-card__meta">
					{standalone ? <StandaloneBadge /> : null}
					{step.hasAcceptanceCriteria ? (
						<span className="step-card__meta-item">
							judged
							{maxRetries > 0 ? (
								<span className="step-card__retries">{`${retryCount}/${maxRetries}`}</span>
							) : null}
						</span>
					) : null}
					{step.manualReview ? <span className="step-card__meta-item">manual review</span> : null}
					{recovery ? <RecoveryMarker step={step} /> : null}
					{command ? (
						<span className="step-card__meta-item step-card__command" data-step-command title={commandTitle(step)}>
							<span className="step-card__command-name">{`Pipeline: ${commandName(step)}`}</span>
						</span>
					) : null}
					{delegated ? <span className="step-card__meta-item">subagent</span> : null}
					{inline ? <span className="step-card__meta-item">inline</span> : null}
					{step.manualRun ? <span className="step-card__meta-item">manual run</span> : null}
					{step.durationMs != null && (step.status === "done" || step.status === "failed") ? (
						<span className="step-card__meta-item">{formatDuration(step.durationMs)}</span>
					) : null}
				</div>
			)}

			{standalone ? <StandaloneFacts step={step} className="step-card__standalone" /> : null}

			{command && (step.onSuccessTask || step.onFailureTask) ? (
				<ul className="step-card__branches" aria-label="Agents inside this command step">
					{(
						[
							["on_success", "On success", step.onSuccessTask],
							["on_failure", "On failure", step.onFailureTask],
						] as const
					).map(([phase, label, task]) =>
						task ? (
							<li
								key={phase}
								className={[
									"step-card__branch",
									phase === "on_success" ? "step-card__branch--success" : "step-card__branch--failure",
									!planMode && running && step.phase === phase ? "step-card__branch--active" : "",
								]
									.filter(Boolean)
									.join(" ")}
							>
								<span className="step-card__branch-label">
									Agent · {label}
									{!planMode && running && step.phase === phase ? " · running" : ""}
								</span>
								<span className="step-card__branch-task">{task}</span>
							</li>
						) : null,
					)}
				</ul>
			) : null}

			{recovery ? (
				<dl className="step-card__recovery" data-step-recovery aria-label="Failure recovery">
					{recoveryDetails(step).map((line) => (
						<div key={line.label} className="step-card__recovery-line">
							<dt>{line.label}</dt>
							<dd className="mono">{line.value}</dd>
						</div>
					))}
				</dl>
			) : null}

			{step.acceptanceCriteria ? (
				<div className="step-card__criteria">
					<span className="step-card__criteria-label">Accepts if:</span>
					<div className="step-card__criteria-body">{step.acceptanceCriteria}</div>
				</div>
			) : null}

			{!isContext && step.notes && step.notes.length > 0 ? <StepTimeline notes={step.notes} standalone={standalone} /> : null}
		</li>
	);
}
