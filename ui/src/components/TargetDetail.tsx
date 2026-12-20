import type { ReactNode } from "react";
import type { TargetDetailRow, TargetLogEntry } from "../api/types.ts";
import { compactTokens, formatUsd, shortId, timeAgo } from "../lib/format.ts";
import { milestoneLook, milestoneNumber, milestoneProgress, milestoneWaitsForQuota, targetReleases } from "../lib/targets.ts";
import { workflowStatusLabel } from "../lib/workflowStatus.ts";
import { StatusBadge, TargetStatusBadge } from "./Badges.tsx";
import { Kpi } from "./Kpi.tsx";

const LOG_TONES: Record<string, string> = {
	wake: "badge badge--info",
	decision: "badge badge--agent",
	release: "badge badge--success",
	fail: "badge badge--danger",
	operator: "badge badge--neutral",
};

interface TargetDetailProps {
	target: TargetDetailRow | null;
	error: string | null;
	/** The list no longer has it: removed on its hub while this was open. */
	missing: boolean;
	onClose: () => void;
	onOpenWorkflow: (workflowId: string) => void;
}

/**
 * One Target, read only: what it is for, how far it is, what each milestone ran and
 * what its planner decided. It is edited in the hub, so nothing here changes it: the
 * only controls close the panel or open a workflow in Activity.
 */
export function TargetDetail({ target, error, missing, onClose, onOpenWorkflow }: TargetDetailProps) {
	// Every state keeps the Close button: once the Target is gone from the list, no row is left to close it from.
	if (missing || error || !target) {
		return (
			<>
				<DetailHead onClose={onClose} />
				{missing ? (
					<div className="empty">This Target is no longer reported: it was removed on its hub.</div>
				) : error ? (
					<div className="err">{`Target detail: ${error}`}</div>
				) : (
					<div className="empty">Loading Target...</div>
				)}
			</>
		);
	}
	const { done, total } = milestoneProgress(target.milestones);
	const releases = targetReleases(target.milestones);
	const milestones = new Map(target.milestones.map((m) => [m.milestoneId, m]));
	const { planner } = target;
	return (
		<>
			<DetailHead onClose={onClose}>
				<span className="wf-title">{target.name}</span>
				<span className="mono wf-id">{shortId(target.targetId)}</span>
				<TargetStatusBadge status={target.displayStatus} />
				{planner ? (
					<span className="badge badge--agent" title={`The planner is the workflow "${planner.name}"`}>
						{`planner · ${planner.agent ?? "unknown"}`}
					</span>
				) : (
					<span className="badge badge--neutral" title="No planner workflow: its milestones are planned by hand">no planner</span>
				)}
				{target.user ? <span className="wf-user">{target.user}</span> : null}
				<span className="target-readonly">Read only · edit in the hub</span>
			</DetailHead>

			<div className="target-goal">
				<section>
					<h3>Goal</h3>
					<p>{target.goal || "Not set."}</p>
				</section>
				<section>
					<h3>Done when</h3>
					<p>{target.doneCriteria || "Not set."}</p>
				</section>
			</div>

			<div className="kpis">
				<Kpi label="Milestones done" value={`${done} / ${total}`} />
				<Kpi label="Workflows" value={target.workflowCount} hint={planner ? "+ planner" : null} />
				<Kpi label="Releases" value={releases.length} />
				<Kpi
					label="Est. cost"
					value={formatUsd(target.estCost)}
					hint={`${compactTokens(target.tokensIn)} in · ${compactTokens(target.tokensOut)} out`}
				/>
			</div>

			<div className="target-cols">
				<section>
					<h3>Milestones</h3>
					{target.milestones.length === 0 ? <div className="empty">No milestones yet.</div> : null}
					<ol className="target-timeline">
						{target.milestones.map((m) => {
							// A failed milestone whose workflow waits for quota is never shown as failed (see milestoneLook).
							const look = milestoneLook(m.status, m.workflows);
							return (
							<li key={m.milestoneId ?? m.position} className="target-milestone">
								<span className={`target-dot target-status--${look}`} aria-hidden="true" />
								<div className="target-milestone__head">
									<h4>{`${milestoneNumber(m.position)} · ${m.title}`}</h4>
									<StatusBadge status={look} />
									{milestoneWaitsForQuota(m.workflows) ? <span className="target-quota-hint" data-quota-hint>waiting for quota</span> : null}
									{m.release ? <span className="badge badge--success" title={m.release.tag ?? undefined}>{m.release.version ?? m.release.tag}</span> : null}
								</div>
								{m.workflows.length === 0 ? (
									<p className="hint">{m.status === "skipped" ? "Skipped: it is out of the plan." : "No workflows yet."}</p>
								) : (
									<ul className="target-workflows">
										{m.workflows.map((w) => (
											<WorkflowLine key={w.workflowId} workflowId={w.workflowId} name={w.name} status={w.status} onOpen={onOpenWorkflow}>
												{`${w.steps.done}/${w.steps.total} steps · ${compactTokens(w.tokensIn)} / ${compactTokens(w.tokensOut)} · ${formatUsd(w.estCost)}`}
											</WorkflowLine>
										))}
									</ul>
								)}
							</li>
						);
					})}
					</ol>
				</section>

				<div>
					{planner ? (
						<section>
							<h3>Planner</h3>
							<ul className="target-workflows">
								<WorkflowLine workflowId={planner.workflowId} name={planner.name} status={planner.status} onOpen={onOpenWorkflow}>
									{`Plans the next milestone · ${formatUsd(planner.estCost)}`}
								</WorkflowLine>
							</ul>
						</section>
					) : null}

					<section>
						<h3>Releases</h3>
						{releases.length === 0 ? (
							<div className="empty">No releases yet.</div>
						) : (
							<ul className="target-releases">
								{releases.map(({ milestone, release }) => (
									<li key={milestone.milestoneId ?? milestone.position}>
										<span className="badge badge--success">{release.version ?? "release"}</span>
										<span>{`${milestoneNumber(milestone.position)} · ${milestone.title}`}</span>
										{release.tag ? <span className="mono target-muted">{release.tag}</span> : null}
										{release.createdAt ? <span className="target-muted" title={release.createdAt}>{timeAgo(release.createdAt)}</span> : null}
									</li>
								))}
							</ul>
						)}
					</section>

					<section>
						<h3>Planner log</h3>
						{target.log.length === 0 ? (
							<div className="empty">Nothing logged yet.</div>
						) : (
							<div className="feed">
								{target.log.map((entry, i) => (
									<LogLine key={`${entry.createdAt}-${i}`} entry={entry} milestone={milestones.get(entry.milestoneId)?.position ?? null} />
								))}
							</div>
						)}
					</section>
				</div>
			</div>
		</>
	);
}

/** The detail's head row: what it shows, and always the Close button at its end. */
function DetailHead({ onClose, children }: { onClose: () => void; children?: ReactNode }) {
	return (
		<div className="wf-detail-head">
			{children}
			<button type="button" className="btn btn--ghost wf-close" onClick={onClose}>
				Close
			</button>
		</div>
	);
}

/** One workflow of the Target: its name and numbers, its status and the way to it in Activity. */
function WorkflowLine({
	workflowId,
	name,
	status,
	onOpen,
	children,
}: {
	workflowId: string;
	name: string;
	/** Null: linked on the hub, but nothing about it has reached this server. */
	status: string | null;
	onOpen: (workflowId: string) => void;
	children: ReactNode;
}) {
	return (
		<li className="target-workflow">
			<div className="target-workflow__main">
				<span className="target-workflow__name">{name}</span>
				<span className="target-muted">{status === null ? "Not reported to this server yet" : children}</span>
			</div>
			<StatusBadge status={status} label={status === null ? "not reported" : workflowStatusLabel(status)} />
			<button type="button" className="btn btn--sm" disabled={status === null} onClick={() => onOpen(workflowId)}>
				Open in Activity
			</button>
		</li>
	);
}

function LogLine({ entry, milestone }: { entry: TargetLogEntry; milestone: number | null }) {
	return (
		<div className="event">
			<span className="when" title={entry.createdAt ?? undefined}>
				{timeAgo(entry.createdAt)}
			</span>
			<div className="body">
				<span className={(entry.kind && LOG_TONES[entry.kind]) || "badge badge--neutral"}>{entry.kind ?? "note"}</span>
				{milestone === null ? null : <span className="target-muted">{` ${milestoneNumber(milestone)}`}</span>}
				<p className="target-log__message">{entry.message}</p>
			</div>
		</div>
	);
}
