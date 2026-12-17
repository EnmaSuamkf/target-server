import { useState } from "react";
import type { SyncRemoteWorkflowRow, SyncScheduleSeriesRow, WorkflowRow } from "../api/types.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { PHONE_QUERY } from "../lib/breakpoints.ts";
import { compactTokens, formatUsd, shortId, timeAgo } from "../lib/format.ts";
import { isWorkingWorkflowStatus } from "../lib/workflowStatus.ts";
import { DEFAULT_SCHEDULE_FILTER, matchesScheduleFilter, type ScheduleFilter } from "../lib/scheduleView.ts";
import { AgentBadge, SandboxBadge, StatusBadge } from "./Badges.tsx";
import { ScheduleBadges } from "./ScheduleBadges.tsx";
import { ScheduleFilterBar } from "./ScheduleFilterBar.tsx";
import { TargetChip } from "./TargetLink.tsx";

const COLUMNS = ["Workflow", "Target", "User", "Agent", "Sandbox", "Status", "Steps", "Tokens (in / out)", "Est. cost", "Last activity"];

/** Tooltip for the cost cell: why the number is missing, a lower bound, or an estimate. */
function costTitle(w: WorkflowRow): string {
	return w.costUsd == null
		? "No pricing rule matches this workflow's usage. Add one in Settings."
		: w.costPartial
			? "Lower bound: some sessions have no pricing rule and are not included."
			: "Estimated from the pricing table, or the hub's own cost when it reports one.";
}

function costText(w: WorkflowRow): string {
	return w.costUsd == null ? "-" : `${w.costPartial ? ">=" : ""}${formatUsd(w.costUsd)}`;
}

function tokensText(w: WorkflowRow): string {
	return `${compactTokens(w.tokens.input)} / ${compactTokens(w.tokens.output)}`;
}

/** Steps cell: `done/total` plus the hub's thin progress bar. */
export function StepsProgress({ workflow: w }: { workflow: WorkflowRow }) {
	// The server derives `stepsTotal` from the plan events AND the largest
	// order_index seen, so pending steps and pre-step.added workflows count too.
	// The local max() is just a fallback for older servers.
	const total = w.stepsTotal ?? Math.max(w.stepsAdded, w.stepsStarted, w.stepsDone + w.stepsFailed);
	const pct = total > 0 ? Math.min(100, Math.round((w.stepsDone / total) * 100)) : 0;
	// A recovering workflow is still in progress: an agent is fixing the plan of the step that failed.
	const tone = w.status === "recovering" ? "progress__fill--running" : w.stepsFailed > 0 ? "progress__fill--failed" : isWorkingWorkflowStatus(w.status) ? "progress__fill--running" : "";
	return (
		<div className="steps-cell">
			<span className="mono steps-n">{`${w.stepsDone}/${total}`}</span>
			<span className="progress">
				<span className={`progress__fill ${tone}`.trimEnd()} style={{ width: `${pct}%` }} />
			</span>
		</div>
	);
}

interface WorkflowsTableProps {
	workflows: WorkflowRow[] | null;
	selectedId: string;
	onSelect: (id: string) => void;
	/** Opens the Target a workflow belongs to. */
	onOpenTarget: (targetId: string) => void;
	/** Remote workflows, joined to reported rows by local id; null when the viewer cannot see them. */
	remoteWorkflows?: SyncRemoteWorkflowRow[] | null;
	series?: SyncScheduleSeriesRow[] | null;
}

/** The workflow-centric fleet view: one row per reported workflow. */
export function WorkflowsTable({ workflows, selectedId, onSelect, onOpenTarget, remoteWorkflows = null, series = null }: WorkflowsTableProps) {
	const [filter, setFilter] = useState<ScheduleFilter>(DEFAULT_SCHEDULE_FILTER);
	// At or below the phone breakpoint each workflow is a labelled card: ten
	// columns cannot share 390px without breaking names over six lines.
	const phone = useMediaQuery(PHONE_QUERY);
	if (!workflows || workflows.length === 0) return <div className="empty">No workflows reported in this range.</div>;
	const remoteByLocalId = new Map((remoteWorkflows ?? []).filter((r) => r.local_id).map((r) => [r.local_id as string, r]));
	const seriesById = new Map((series ?? []).map((s) => [s.id, s]));
	// Schedule and archive state lives on the remote workflow. A workflow that is
	// not remote has neither, so it only shows under "All".
	const visible = remoteWorkflows
		? workflows.filter((w) => {
				const remote = remoteByLocalId.get(w.workflowId);
				return remote ? matchesScheduleFilter(remote, filter) : filter === "all";
			})
		: workflows;
	return (
		<>
		{remoteWorkflows ? <ScheduleFilterBar value={filter} onChange={setFilter} /> : null}
		{visible.length === 0 ? <div className="empty">No workflows match this filter.</div> : phone ? (
		<ul className="wf-cards" aria-label="Workflows">
			{visible.map((w) => {
				const remote = remoteByLocalId.get(w.workflowId);
				const selected = w.workflowId === selectedId;
				const toggle = () => onSelect(selected ? "" : w.workflowId);
				return (
					<li key={w.workflowId} className={`wf-card-item${selected ? " wf-card-item--selected" : ""}`} onClick={toggle}>
						<div className="wf-card-item__head">
							<button
								type="button"
								className="wf-card-item__open"
								aria-expanded={selected}
								title={selected ? "Close the detail" : "Inspect this workflow"}
								onClick={(e) => {
									e.stopPropagation();
									toggle();
								}}
							>
								<span className="wf-name">{w.name}</span>
							</button>
							<span className="mono wf-id">{shortId(w.workflowId)}</span>
							{remote ? <ScheduleBadges workflow={remote} series={remote.series_id ? seriesById.get(remote.series_id) : null} /> : null}
						</div>
						<dl className="wf-card-item__facts">
							{w.target ? (
								<div className="wf-card-item__fact wf-card-item__fact--wide">
									<dt>Target</dt>
									<dd><TargetChip workflow={w} onOpenTarget={onOpenTarget} /></dd>
								</div>
							) : null}
							<div className="wf-card-item__fact">
								<dt>Status</dt>
								<dd><StatusBadge status={w.status} /></dd>
							</div>
							<div className="wf-card-item__fact">
								<dt>User</dt>
								<dd>{w.user || <span className="badge badge--neutral">anonymous</span>}</dd>
							</div>
							<div className="wf-card-item__fact">
								<dt>Agent</dt>
								<dd><AgentBadge agent={w.agent} /></dd>
							</div>
							<div className="wf-card-item__fact">
								<dt>Sandbox</dt>
								<dd><SandboxBadge sandbox={w.sandbox} image={w.image} /></dd>
							</div>
							<div className="wf-card-item__fact wf-card-item__fact--wide">
								<dt>Steps</dt>
								<dd><StepsProgress workflow={w} /></dd>
							</div>
							<div className="wf-card-item__fact">
								<dt>Tokens (in / out)</dt>
								<dd className="mono">{tokensText(w)}</dd>
							</div>
							<div className="wf-card-item__fact">
								<dt>Est. cost</dt>
								<dd className="mono" title={costTitle(w)}>{costText(w)}</dd>
							</div>
							<div className="wf-card-item__fact">
								<dt>Last activity</dt>
								<dd className="mono">{timeAgo(w.lastActivityAt)}</dd>
							</div>
						</dl>
					</li>
				);
			})}
		</ul>
		) : (
		<div className="wf-table-scroll">
		<table className="wf-table">
			<thead>
				<tr>
					{COLUMNS.map((c) => (
						<th key={c}>{c}</th>
					))}
				</tr>
			</thead>
			<tbody>
				{visible.map((w) => {
					const remote = remoteByLocalId.get(w.workflowId);
					const selected = w.workflowId === selectedId;
					return (
						<tr
							key={w.workflowId}
							className={`wf-row${selected ? " wf-row--selected" : ""}`}
							title={selected ? "Click to close the detail" : "Click to inspect this workflow"}
							onClick={() => onSelect(selected ? "" : w.workflowId)}
						>
							<td>
								<div className="wf-name">
									{w.name}
									{remote ? <ScheduleBadges workflow={remote} series={remote.series_id ? seriesById.get(remote.series_id) : null} /> : null}
								</div>
								<div className="mono wf-id">{shortId(w.workflowId)}</div>
							</td>
							<td>{w.target ? <TargetChip workflow={w} onOpenTarget={onOpenTarget} /> : "-"}</td>
							<td>{w.user || <span className="badge badge--neutral">anonymous</span>}</td>
							<td>
								<AgentBadge agent={w.agent} />
							</td>
							<td>
								<SandboxBadge sandbox={w.sandbox} image={w.image} />
							</td>
							<td>
								<StatusBadge status={w.status} />
							</td>
							<td>
								<StepsProgress workflow={w} />
							</td>
							<td className="mono">{tokensText(w)}</td>
							<td className="mono" title={costTitle(w)}>
								{costText(w)}
							</td>
							<td className="mono">{timeAgo(w.lastActivityAt)}</td>
						</tr>
					);
				})}
			</tbody>
		</table>
		</div>
		)}
		</>
	);
}
