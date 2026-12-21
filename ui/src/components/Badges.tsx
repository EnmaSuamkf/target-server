import { badgeClass, kindLabel, kindTip } from "../api/kinds.ts";
import type { StepStatus, TargetDisplayStatus, WorkflowStatus } from "../api/types.ts";
import { recoveryMarkerLabel, recoveryMarkerTitle, type StepRecoveryFields } from "../lib/recovery.ts";
import { workflowStatusLabel } from "../lib/workflowStatus.ts";

/** Kind badge: friendly label + explanation tooltip, raw kind kept in title. */
export function KindBadge({ kind }: { kind: string }) {
	return (
		<span className={badgeClass(kind)} title={`${kind} - ${kindTip(kind)}`}>
			{kindLabel(kind)}
		</span>
	);
}

/** Own-activity scope: the dashboard is restricted to hubs linked to this account. */
export function ActivityScopeBadge() {
	return (
		<span className="badge badge--info" title="Only events and workflows from Target hubs linked to your account">
			Showing only your activity
		</span>
	);
}

/** Agent badge: the CLI that runs the workflow's steps (free-code, claude…). */
export function AgentBadge({ agent }: { agent: string | null }) {
	if (!agent) {
		return (
			<span className="badge badge--neutral" title="This workflow never reported its agent (created before the hub reported it)">
				unknown
			</span>
		);
	}
	return (
		<span className="badge badge--agent" title={`Runs on the ${agent} agent`}>
			{agent}
		</span>
	);
}

/** Sandbox badge: where the agent runs — "local" (host) or docker + image. */
export function SandboxBadge({ sandbox, image }: { sandbox: string | null; image: string | null }) {
	if (!sandbox) {
		return (
			<span className="badge badge--neutral" title="This workflow never reported its sandbox (created before the hub reported it)">
				unknown
			</span>
		);
	}
	if (sandbox === "docker") {
		return (
			<span className="badge badge--info" title={image ? `Runs inside the docker image ${image}` : "Runs inside docker"}>
				docker
			</span>
		);
	}
	return (
		<span className="badge badge--neutral" title="Runs directly on the user's machine (no container)">
			local
		</span>
	);
}

const STATUS_TONES: Record<string, string> = {
	running: "badge badge--info",
	// A Failure recovery agent is fixing the plan: its own violet, like the hub's.
	recovering: "badge badge--recovering",
	completed: "badge badge--success",
	waiting: "badge badge--attention",
	done: "badge badge--success",
	failed: "badge badge--danger",
	draft: "badge badge--neutral",
	pending: "badge badge--neutral",
	// A step waiting to retry: a pending step with a retry time. Its own warning tone, dashed (see global.css).
	retrying: "badge badge--retrying",
	// Active and not failed: held for quota, it resumes by itself. The attention tone, with a steady dot.
	quota_wait: "badge badge--attention",
	deleting: "badge badge--warn",
};

const SYNC_ARROWS_SVG = (
	<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
		<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" strokeLinecap="round" strokeLinejoin="round" />
		<path d="M3 3v5h5" strokeLinecap="round" strokeLinejoin="round" />
		<path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" strokeLinecap="round" strokeLinejoin="round" />
		<path d="M16 16h5v5" strokeLinecap="round" strokeLinejoin="round" />
	</svg>
);

/** Sync indicator — same sync icon; spins while syncing, static green when synced. */
function SyncLinkIcon({ synced, title }: { synced: boolean; title: string }) {
	return (
		<span
			className={`sync-link-icon${synced ? " sync-link-icon--synced" : " sync-link-icon--syncing"}`}
			title={title}
			aria-label={title}
			role="img"
		>
			{SYNC_ARROWS_SVG}
		</span>
	);
}

const STEP_ACKED = new Set(["running", "waiting", "done", "completed", "failed"]);

/** Whether a mirrored step is confirmed on the client. */
export function isStepSyncedOnClient(
	step: { on_client?: boolean; status?: string | null },
	workflowOnClient: boolean,
): boolean {
	if (!workflowOnClient) return false;
	const s = step.status ?? "pending";
	return Boolean(step.on_client) || STEP_ACKED.has(s);
}

/** Count steps still waiting to be applied on the client. */
export function countStepsPendingSync(
	steps: { on_client?: boolean; status?: string | null }[],
	workflowOnClient: boolean,
): number {
	if (!workflowOnClient) return 0;
	return steps.filter((step) => !isStepSyncedOnClient(step, true)).length;
}

/** Whether a remote workflow is fully synced (on client and every step applied). */
export function ClientSyncBadge({
	localId,
	stepsPendingSync = 0,
}: {
	localId: string | null;
	stepsPendingSync?: number;
}) {
	const workflowOnClient = Boolean(localId);
	const synced = workflowOnClient && stepsPendingSync === 0;
	const title = !workflowOnClient
		? "Syncing to client — waiting for workflow.create to be applied"
		: stepsPendingSync > 0
			? `Syncing to client — ${stepsPendingSync} step${stepsPendingSync === 1 ? "" : "s"} still applying`
			: `Synced to client · ${localId}`;
	return <SyncLinkIcon synced={synced} title={title} />;
}

/** Step sync indicator — same icon language as the workflow badge. */
export function StepClientBadge({
	status,
	workflowOnClient,
	onClient = false,
	showRunStatus = true,
}: {
	status: StepStatus | string | null;
	workflowOnClient: boolean;
	onClient?: boolean;
	/** When false, only the sync icon is shown (plan editor — live run state lives elsewhere). */
	showRunStatus?: boolean;
}) {
	const s = status ?? "pending";
	const synced = isStepSyncedOnClient({ on_client: onClient, status: s }, workflowOnClient);
	const title = !workflowOnClient
		? "Syncing — workflow not on client yet"
		: synced
			? showRunStatus
				? `Synced on client · step status: ${s}`
				: "Synced on client"
			: "Syncing — waiting for step changes to be applied on the client";
	return (
		<span className="sync-step-client">
			<SyncLinkIcon synced={synced} title={title} />
			{showRunStatus ? <StatusBadge status={s as StepStatus} /> : null}
		</span>
	);
}

/**
 * Workflow/step run state → the badge tone the hub gives that state.
 * `label` is the text to show when it is not the status itself (a retry wait
 * shows its countdown, but keeps the `retrying` tone).
 */
export function StatusBadge({ status, label }: { status: WorkflowStatus | StepStatus | null; label?: string }) {
	const tone = (status && STATUS_TONES[status]) || "badge badge--neutral";
	return (
		<span className={tone}>
			{/* Pulsing while work is in flight: the run itself, or a recovery agent fixing its plan. */}
			{status === "running" || status === "recovering" ? <span className="badge__dot" /> : null}
			{/* A retry wait has a steady dot: the pulse means "running now", and a retry is not running yet. */}
			{status === "retrying" ? <span className="badge__dot badge__dot--steady" /> : null}
			{/* Held for quota: active, but not running, so the dot is steady and does not pulse. */}
			{status === "quota_wait" ? <span className="badge__dot badge__dot--steady" /> : null}
			{label ?? workflowStatusLabel(status)}
		</span>
	);
}

const TARGET_STATUS_TONES: Record<string, string> = {
	active: "badge badge--info",
	// Active, but its planner is paused: nothing new starts until it resumes.
	paused: "badge badge--warn",
	achieved: "badge badge--success",
};

/** A Target's display status; draft, abandoned and anything newer stay neutral. */
export function TargetStatusBadge({ status }: { status: TargetDisplayStatus }) {
	return <span className={TARGET_STATUS_TONES[status] ?? "badge badge--neutral"}>{status}</span>;
}

/**
 * A step's Failure recovery marker: shown while "Recover on failure" is on, with
 * the budget once a recovery has been used ("Recovery 1/1"). Renders nothing for
 * a step with the toggle off and no recovery used. The same marker as the hub's.
 */
export function RecoveryMarker({ step }: { step: StepRecoveryFields }): React.JSX.Element | null {
	const label = recoveryMarkerLabel(step);
	if (!label) return null;
	return (
		<span className="badge badge--recovery" title={recoveryMarkerTitle(step)} data-recovery-marker>
			<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
				<path d="M3 12a9 9 0 1 0 3-6.7" />
				<path d="M3 4v5h5" />
			</svg>
			{label}
		</span>
	);
}
