import { useState } from "react";
import type { TargetMilestoneState, TargetRow } from "../api/types.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { PHONE_QUERY } from "../lib/breakpoints.ts";
import { formatUsd, shortId, timeAgo } from "../lib/format.ts";
import { matchesTargetFilter, milestoneNumber, milestoneProgress, TARGET_FILTERS, targetTotals, type TargetFilter } from "../lib/targets.ts";
import { TargetStatusBadge } from "./Badges.tsx";
import { Kpi } from "./Kpi.tsx";

const COLUMNS = ["Target", "User", "Status", "Milestones", "Current", "Workflows", "Est. cost", "Last activity"];

/** Milestones cell: one segment per milestone, coloured by its status, and `done/total`. */
function MilestonesProgress({ milestones }: { milestones: TargetMilestoneState[] }) {
	const { counted, done, total } = milestoneProgress(milestones);
	return (
		<div className="target-progress">
			<span className="mono target-progress__n">{`${done}/${total}`}</span>
			{total > 0 ? (
				<span className="target-segments" role="img" aria-label={`Milestones: ${counted.map((m) => m.status).join(", ")}`}>
					{counted.map((m) => (
						<span
							key={m.position}
							className={`target-segment target-status--${m.status}`}
							title={`${milestoneNumber(m.position)} · ${m.title}: ${m.status}`}
						/>
					))}
				</span>
			) : null}
		</div>
	);
}

function currentText(target: TargetRow): string {
	return target.current ? `${milestoneNumber(target.current.position)} · ${target.current.title}` : "-";
}

function costTitle(target: TargetRow): string {
	return target.estCost == null
		? "No pricing rule matches the usage of its workflows. Add one in Settings."
		: "The priced usage of its workflows and its planner. Usage with no pricing rule is not included: Activity marks those workflows with >= or -.";
}

const anonymous = <span className="badge badge--neutral">anonymous</span>;

interface TargetsTableProps {
	/** Every Target in the viewer's scope; null while loading. */
	targets: TargetRow[] | null;
	selectedId: string;
	onSelect: (id: string) => void;
}

/** The Targets tab's list: the KPI row, the status filters and one row per Target (a card on a phone). */
export function TargetsTable({ targets, selectedId, onSelect }: TargetsTableProps) {
	const [filter, setFilter] = useState<TargetFilter>("all");
	const phone = useMediaQuery(PHONE_QUERY);
	const totals = targets ? targetTotals(targets) : null;
	const visible = (targets ?? []).filter((t) => matchesTargetFilter(t, filter));
	return (
		<>
			<div className="kpis">
				<Kpi label="Targets" value={totals ? totals.targets : "..."} tone="accent" />
				<Kpi label="Active" value={totals ? totals.active : "..."} />
				<Kpi label="Milestones done" value={totals ? `${totals.milestonesDone} / ${totals.milestones}` : "..."} />
				{/* Null cost means nothing was priced, which is not the same as free. */}
				<Kpi label="Est. cost" value={totals ? formatUsd(totals.estCost) : "..."} />
			</div>

			<div className="panel">
				<h2>Targets</h2>
				<div className="schedule-filters" role="group" aria-label="Status filter">
					{TARGET_FILTERS.map((f) => (
						<button
							key={f.id}
							type="button"
							className={`btn btn--sm${filter === f.id ? " btn--on" : ""}`}
							aria-pressed={filter === f.id}
							title={f.tip}
							onClick={() => setFilter(f.id)}
						>
							{f.label}
						</button>
					))}
				</div>
				{targets === null ? (
					<div className="empty">Loading Targets...</div>
				) : targets.length === 0 ? (
					<div className="empty">No Targets reported yet. They are created in a Target hub, and show here when the hub reports to this server.</div>
				) : visible.length === 0 ? (
					<div className="empty">No Targets with this status.</div>
				) : phone ? (
					<ul className="wf-cards" aria-label="Targets">
						{visible.map((t) => {
							const selected = t.targetId === selectedId;
							const toggle = () => onSelect(selected ? "" : t.targetId);
							return (
								<li key={t.targetId} className={`wf-card-item${selected ? " wf-card-item--selected" : ""}`} onClick={toggle}>
									<div className="wf-card-item__head">
										<button
											type="button"
											className="wf-card-item__open"
											aria-expanded={selected}
											onClick={(e) => {
												e.stopPropagation();
												toggle();
											}}
										>
											<span className="wf-name">{t.name}</span>
										</button>
										<span className="mono wf-id" title={t.instanceId}>{shortId(t.instanceId)}</span>
									</div>
									<dl className="wf-card-item__facts">
										<div className="wf-card-item__fact">
											<dt>Status</dt>
											<dd><TargetStatusBadge status={t.displayStatus} /></dd>
										</div>
										<div className="wf-card-item__fact">
											<dt>User</dt>
											<dd>{t.user || anonymous}</dd>
										</div>
										<div className="wf-card-item__fact wf-card-item__fact--wide">
											<dt>Milestones</dt>
											<dd><MilestonesProgress milestones={t.milestones} /></dd>
										</div>
										<div className="wf-card-item__fact wf-card-item__fact--wide">
											<dt>Current</dt>
											<dd>{currentText(t)}</dd>
										</div>
										<div className="wf-card-item__fact">
											<dt>Workflows</dt>
											<dd className="mono">{t.workflowCount}</dd>
										</div>
										<div className="wf-card-item__fact">
											<dt>Est. cost</dt>
											<dd className="mono" title={costTitle(t)}>{formatUsd(t.estCost)}</dd>
										</div>
										<div className="wf-card-item__fact">
											<dt>Last activity</dt>
											<dd className="mono">{timeAgo(t.lastActivity)}</dd>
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
								{visible.map((t) => {
									const selected = t.targetId === selectedId;
									const toggle = () => onSelect(selected ? "" : t.targetId);
									return (
										<tr
											key={t.targetId}
											className={`wf-row${selected ? " wf-row--selected" : ""}`}
											title={selected ? "Click to close the detail" : "Click to see this Target's milestones"}
											onClick={toggle}
										>
											<td>
												{/* A real button, so the row opens from the keyboard too. */}
												<button
													type="button"
													className="wf-name target-open"
													aria-expanded={selected}
													onClick={(e) => {
														e.stopPropagation();
														toggle();
													}}
												>
													{t.name}
												</button>
												<div className="mono wf-id" title={t.instanceId}>{shortId(t.instanceId)}</div>
											</td>
											<td>{t.user || anonymous}</td>
											<td><TargetStatusBadge status={t.displayStatus} /></td>
											<td><MilestonesProgress milestones={t.milestones} /></td>
											<td>{currentText(t)}</td>
											<td className="mono">{t.workflowCount}</td>
											<td className="mono" title={costTitle(t)}>{formatUsd(t.estCost)}</td>
											<td className="mono">{timeAgo(t.lastActivity)}</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
				{visible.length > 0 ? <div className="panel-note">Click a Target to see its milestones, workflows and planner log.</div> : null}
			</div>
		</>
	);
}
