import type { WorkflowRow } from "../api/types.ts";
import { milestoneNumber } from "../lib/targets.ts";

interface TargetLinkProps {
	workflow: Pick<WorkflowRow, "targetId" | "target">;
	onOpenTarget: (targetId: string) => void;
}

/** Activity's chip for a workflow that belongs to a Target: "<target> · M2". Opens the Target. */
export function TargetChip({ workflow: { targetId, target }, onOpenTarget }: TargetLinkProps) {
	if (!targetId || !target) return null;
	const milestone = target.position == null ? null : milestoneNumber(target.position);
	return (
		<button
			type="button"
			className="target-chip"
			title={`Open the Target ${target.name}${milestone ? ` (${milestone}${target.title ? ` · ${target.title}` : ""})` : ""}`}
			onClick={(e) => {
				// The row around it opens the workflow.
				e.stopPropagation();
				onOpenTarget(targetId);
			}}
		>
			<span className="target-chip__name">{target.name}</span>
			{milestone ? <span className="target-chip__milestone">{`· ${milestone}`}</span> : null}
		</button>
	);
}

/** The workflow detail's breadcrumb: "Target <name> › M2 · title". Plain text where there is no Targets tab to open. */
export function TargetCrumb({
	workflow: { targetId, target },
	onOpenTarget = null,
}: {
	workflow: TargetLinkProps["workflow"];
	onOpenTarget?: TargetLinkProps["onOpenTarget"] | null;
}) {
	if (!targetId || !target) return null;
	return (
		<span className="target-crumb" data-target-crumb>
			<span className="target-crumb__label">Target</span>{" "}
			{onOpenTarget ? (
				<button type="button" className="target-crumb__open" title="Open this Target" onClick={() => onOpenTarget(targetId)}>
					{target.name}
				</button>
			) : (
				<span>{target.name}</span>
			)}
			{target.position == null ? null : <span>{` › ${milestoneNumber(target.position)}${target.title ? ` · ${target.title}` : ""}`}</span>}
		</span>
	);
}
