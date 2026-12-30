import { useState } from "react";
import type { WorkflowDetailResponse } from "../api/types.ts";
import { compactNumber, formatUsd, shortId } from "../lib/format.ts";
import { recoveryAgentLabel, recoveryEffortLabel, recoveryModelLabel } from "../lib/recovery.ts";
import { sessionTotals, standaloneSessionStep } from "../lib/standalone.ts";
import { AgentBadge, SandboxBadge, StatusBadge } from "./Badges.tsx";
import { EventFeed } from "./EventFeed.tsx";
import { QuotaWaitPanel } from "./QuotaWaitPanel.tsx";
import { StandaloneMark } from "./Standalone.tsx";
import { StepCanvas } from "./StepCanvas.tsx";
import { TargetCrumb } from "./TargetLink.tsx";
import { UsageMeter } from "./UsageMeter.tsx";
import { WorkflowCanvas } from "./WorkflowCanvas.tsx";

interface WorkflowDetailProps {
	detail: WorkflowDetailResponse | null;
	error: string | null;
	onClose: () => void;
	/** Hide the close control when embedded inside another panel. */
	embedded?: boolean;
	/** Opens the Target the workflow belongs to; without it the Target is only named. */
	onOpenTarget?: (targetId: string) => void;
}

/**
 * The expanded workflow: header, its steps, and its recent events.
 *
 * The steps are shown two ways because they answer two questions. The canvas is
 * the operator's own picture — what runs after what, what is judged, where the
 * run currently is — and it is the default, since reproducing it here is the
 * whole point of reporting the plan. The list is the same steps read as a
 * record: numbers, durations, one row at a time, which is what you want when
 * you are reading a finished run rather than watching a live one.
 *
 * Under them comes the token usage, one meter per Claude session, printed the
 * way the operator's own client prints it — the point of reporting usage at all
 * is that the two agree. Those are the main conversation's: a standalone step
 * runs in a session of its own, listed apart with its step, so its window is
 * never read as the conversation's.
 */
export function WorkflowDetail({ detail, error, onClose, embedded = false, onOpenTarget }: WorkflowDetailProps) {
	const [view, setView] = useState<"canvas" | "list">("canvas");
	const [showAllUsageSessions, setShowAllUsageSessions] = useState(false);
	if (error) return <div className="err">{`Workflow detail: ${error}`}</div>;
	if (!detail) return <div className="empty">Loading workflow...</div>;
	const w = detail.workflow;
	// Lifecycle events can only describe steps that have already run, so without
	// a snapshot the canvas would quietly omit everything still ahead of the
	// cursor. Better to say the hub is too old than to draw half a workflow.
	const canDrawCanvas = w.hasPlan !== false;
	// A server older than the usage readout sends no `usage` at all; treat that
	// the same as a workflow that never reported a snapshot.
	const usage = detail.usage;
	const sessions = usage?.sessions ?? [];
	const mainTotals = sessionTotals(sessions);
	const standaloneSessions = usage?.standaloneSessions ?? [];
	// Restarts create a new Claude session each time — mirror the hub and show the
	// current one by default, not every historical context bar stacked together.
	const visibleSessions =
		showAllUsageSessions || sessions.length <= 1 ? sessions : sessions.slice(0, 1);
	return (
		<>
			<div className="wf-detail-head">
				<span className="wf-title">{w.name}</span>
				<span className="mono wf-id">{shortId(w.workflowId)}</span>
				<StatusBadge status={w.status} />
				<AgentBadge agent={w.agent} />
				<SandboxBadge sandbox={w.sandbox} image={w.image} />
				{w.user ? <span className="wf-user">{w.user}</span> : null}
				<TargetCrumb workflow={w} onOpenTarget={onOpenTarget ?? null} />
				<span
					className="wf-recovery-model"
					data-recovery-model
					title="The model a Failure recovery agent runs with when a step with Recover on failure fails for good. CLI default = the agent CLI's own default model."
				>
					<span className="wf-recovery-model__label">Recovery model</span>
					<span className={`mono${w.recoveryModel ? "" : " wf-recovery-model__default"}`}>{recoveryModelLabel(w.recoveryModel)}</span>
				</span>
				<span
					className="wf-recovery-model"
					data-recovery-effort
					title="The effort (how much it reasons) a Failure recovery agent runs with. CLI default = the agent CLI's own default level."
				>
					<span className="wf-recovery-model__label">Recovery effort</span>
					<span className={`mono${w.recoveryEffort ? "" : " wf-recovery-model__default"}`}>{recoveryEffortLabel(w.recoveryEffort)}</span>
				</span>
				{/* Absent from a hub that never sent the key: then there is no agent to show. */}
				{w.recoveryAgent !== undefined ? (
					<span
						className="wf-recovery-model"
						data-recovery-agent
						title="The agent a Failure recovery runs with when a step with Recover on failure fails for good. Workflow's agent = the agent the workflow's own steps run with."
					>
						<span className="wf-recovery-model__label">Recovery agent</span>
						<span className={`mono${w.recoveryAgent ? "" : " wf-recovery-model__default"}`}>{recoveryAgentLabel(w.recoveryAgent)}</span>
					</span>
				) : null}
				{embedded ? null : (
					<button type="button" className="btn btn--ghost wf-close" onClick={onClose}>
						Close
					</button>
				)}
			</div>

			<QuotaWaitPanel wait={w.quotaWait} />

			<div className="wf-view-switch">
				<button
					type="button"
					className={`btn btn--sm${view === "canvas" ? " btn--on" : ""}`}
					onClick={() => setView("canvas")}
					aria-pressed={view === "canvas"}
				>
					Canvas
				</button>
				<button
					type="button"
					className={`btn btn--sm${view === "list" ? " btn--on" : ""}`}
					onClick={() => setView("list")}
					aria-pressed={view === "list"}
				>
					List
				</button>
			</div>

			{view === "list" ? (
				<StepCanvas steps={detail.steps} />
			) : canDrawCanvas ? (
				<WorkflowCanvas steps={detail.steps} workflowStatus={w.status} />
			) : (
				<div className="wf-no-plan">
					This workflow has not reported a plan snapshot, so its canvas cannot be drawn faithfully — the
					steps that never ran are not in the event stream. Update the reporting Target instance, or use the
					list view.
				</div>
			)}

			<h3>Token usage</h3>
			{sessions.length === 0 ? (
				<div className="empty">
					{standaloneSessions.length === 0
						? "No usage snapshots reported for this workflow."
						: "No usage reported for the main conversation yet."}
				</div>
			) : (
				<div data-main-usage>
					{standaloneSessions.length > 0 ? <p className="usage-heading">Main conversation</p> : null}
					{sessions.length > 1 ? (
						<div className="panel-note usage-summary">
							<span>
								{showAllUsageSessions
									? `${sessions.length} sessions · in ${compactNumber(mainTotals.inputTokens)} · out ${compactNumber(mainTotals.outputTokens)} in total`
									: `Latest of ${sessions.length} sessions · in ${compactNumber(visibleSessions[0]?.inputTokens ?? 0)} · out ${compactNumber(visibleSessions[0]?.outputTokens ?? 0)}`}
							</span>
							<button
								type="button"
								className="btn btn--sm btn--ghost"
								onClick={() => setShowAllUsageSessions((v) => !v)}
							>
								{showAllUsageSessions ? "Show latest only" : `Show all ${sessions.length} sessions`}
							</button>
						</div>
					) : null}
					<div className="usage-list">
						{visibleSessions.map((u) => (
							<UsageMeter key={u.sessionId ?? u.receivedAt} usage={u} />
						))}
					</div>
				</div>
			)}
			{usage && standaloneSessions.length > 0 ? (
				<section className="usage-standalone" data-standalone-usage aria-label="Usage of the standalone steps">
					<p className="usage-heading usage-heading--standalone">
						<StandaloneMark />
						Standalone steps
					</p>
					<p className="hint">Each ran in a session of its own, so none of this is in the main conversation's context.</p>
					<ul className="usage-standalone__list">
						{standaloneSessions.map((u) => {
							const step = standaloneSessionStep(detail.steps, u.stepId);
							return (
								<li key={u.sessionId ?? u.stepId ?? u.receivedAt} data-standalone-session>
									<p className="usage-standalone__step">
										<strong>{step.label}</strong>
										{step.description ? ` · ${step.description}` : ""}
									</p>
									<UsageMeter usage={u} />
								</li>
							);
						})}
					</ul>
					<p className="usage__totals" data-usage-total>
						{`Whole workflow, standalone steps included: in ${compactNumber(usage.inputTokens)} · out ${compactNumber(usage.outputTokens)}`}
						{usage.costUsd == null ? "" : ` · cost ${usage.unpricedSessions ? "at least " : ""}${formatUsd(usage.costUsd)}`}
					</p>
				</section>
			) : null}

			<h3>Recent events</h3>
			<EventFeed events={detail.events} />
		</>
	);
}
