/**
 * Pure rules of the Targets tab: what the filters keep, how progress is counted and
 * what the KPI row adds up to. Kept out of the components so node:test can load them
 * without a DOM.
 */
import type { TargetMilestone, TargetMilestoneState, TargetMilestoneStatus, TargetRelease, TargetRow } from "../api/types.ts";

export type TargetFilter = "all" | "active" | "paused" | "achieved";

export const TARGET_FILTERS: { id: TargetFilter; label: string; tip: string }[] = [
	{ id: "all", label: "All", tip: "Every Target, drafts and abandoned ones included." },
	{ id: "active", label: "Active", tip: "Targets whose planner is working towards the goal." },
	{ id: "paused", label: "Paused", tip: "Active Targets whose planner is paused on the hub." },
	{ id: "achieved", label: "Achieved", tip: "Targets whose done criteria were met." },
];

/** The filters read the display status, so a paused Target is not also active. */
export function matchesTargetFilter(target: Pick<TargetRow, "displayStatus">, filter: TargetFilter): boolean {
	return filter === "all" || target.displayStatus === filter;
}

/** How a milestone is named next to its title: "M2". */
export function milestoneNumber(position: number): string {
	return `M${position}`;
}

export interface MilestoneProgress<T> {
	/** The milestones that count, in order: a skipped one is out of the plan, as on the hub. */
	counted: T[];
	done: number;
	total: number;
}

export function milestoneProgress<T extends Pick<TargetMilestoneState, "status">>(milestones: T[]): MilestoneProgress<T> {
	const counted = milestones.filter((m) => m.status !== "skipped");
	return { counted, done: counted.filter((m) => m.status === "done").length, total: counted.length };
}

/** The KPI row, over every Target in the viewer's scope (the filters do not change it). */
export function targetTotals(targets: TargetRow[]): {
	targets: number;
	active: number;
	milestonesDone: number;
	milestones: number;
	/** Null when no Target could be priced: that is not the same as free. */
	estCost: number | null;
} {
	const progress = targets.map((t) => milestoneProgress(t.milestones));
	const priced = targets.flatMap((t) => (t.estCost == null ? [] : [t.estCost]));
	return {
		targets: targets.length,
		active: targets.filter((t) => t.displayStatus === "active").length,
		milestonesDone: progress.reduce((n, p) => n + p.done, 0),
		milestones: progress.reduce((n, p) => n + p.total, 0),
		estCost: priced.length > 0 ? priced.reduce((n, cost) => n + cost, 0) : null,
	};
}

/** Whether one of a milestone's workflows is held for quota (its status is `quota_wait`). */
export function milestoneWaitsForQuota(workflows: readonly { status: string | null }[]): boolean {
	return workflows.some((w) => w.status === "quota_wait");
}

/**
 * The status a milestone is shown with. A failed milestone whose workflow waits for quota is
 * never shown as failed: it reads `running`, as the hub counts it (the workflow resumes by itself).
 */
export function milestoneLook(status: TargetMilestoneStatus, workflows: readonly { status: string | null }[]): TargetMilestoneStatus {
	return status === "failed" && milestoneWaitsForQuota(workflows) ? "running" : status;
}

/** The milestones' releases, newest first; one without a date goes last. */
export function targetReleases(milestones: TargetMilestone[]): { milestone: TargetMilestone; release: TargetRelease }[] {
	return milestones
		.flatMap((milestone) => (milestone.release ? [{ milestone, release: milestone.release }] : []))
		.sort((a, b) => (b.release.createdAt ?? "").localeCompare(a.release.createdAt ?? ""));
}
