import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
	appendRemoteTemplate,
	cancelRemoteWorkflowSchedule,
	createRemoteWorkflow,
	deleteRemoteWorkflow,
	enqueueRemoteCommand,
	setRemoteWorkflowResourceSets,
	setRemoteWorkflowSchedule,
	setRemoteWorkflowTcps,
	updateRemoteWorkflowContext,
	updateRemoteStepRunSelection,
} from "../api/sync.ts";
import type {
	FieldError,
	ResourceSelection,
	ResourceSetsResponse,
	ScheduleBody,
	SyncClientRow,
	SyncCommand,
	SyncEventRow,
	SyncRemoteStepRow,
	SyncRemoteWorkflowDetailResponse,
	SyncRemoteWorkflowRow,
	SyncScheduleSeriesResponse,
	StandaloneSettings,
	TcpSelection,
	TcpsResponse,
	TemplatesResponse,
	WorkflowDetailResponse,
	WorkflowStep,
} from "../api/types.ts";
import { useApi } from "../hooks/useApi.ts";
import { sameResourceSelections } from "../lib/rciSelection.ts";
import { sameTcpSelections } from "../lib/tcpSelection.ts";
import { DEFAULT_MAX_RECOVERIES } from "../lib/recovery.ts";
import {
	INHERIT_ALL,
	remoteStandaloneSettings,
	remoteStepKindPayload,
	runnerLabel,
	standaloneUnsupportedReason,
	suggestedModels,
	templateUnsupportedReason,
} from "../lib/standalone.ts";
import { isActiveWorkflowStatus, workflowStatusLabel } from "../lib/workflowStatus.ts";
import {
	QUOTA_RECHECK_COMMAND,
	quotaRecheckAvailable,
	quotaRecheckInFlight,
	quotaRecheckOutcome,
	runInFlightLabel,
} from "../lib/quotaWait.ts";
import { QuotaWaitPanel } from "./QuotaWaitPanel.tsx";
import {
	describeSchedule,
	draftFromSeries,
	draftToBody,
	emptyScheduleDraft,
	formatInZone,
	type ScheduleDraft,
} from "../lib/schedule.ts";
import { CollapsibleSection } from "./CollapsibleSection.tsx";
import { Field } from "./Field.tsx";
import { Modal } from "./Modal.tsx";
import { RecoveryFields } from "./RecoveryFields.tsx";
import { ResourceSelectionEditor } from "./ResourceSelectionEditor.tsx";
import { ScheduleBadges } from "./ScheduleBadges.tsx";
import type { EstimateQuery } from "../api/types.ts";
import { EstimateBadge } from "./EstimateBadge.tsx";
import { ScheduleEditor } from "./ScheduleEditor.tsx";
import { ScheduleFilterBar } from "./ScheduleFilterBar.tsx";
import { SeriesView } from "./SeriesView.tsx";
import { DEFAULT_SCHEDULE_FILTER, filterRemoteWorkflows, type ScheduleFilter } from "../lib/scheduleView.ts";
import { TcpSelectionEditor } from "./TcpSelectionEditor.tsx";
import { shortId, timeAgo } from "../lib/format.ts";
import { WorkflowDetail } from "./WorkflowDetail.tsx";
import {
	AgentBadge,
	ClientSyncBadge,
	countStepsPendingSync,
	RecoveryMarker,
	SandboxBadge,
	StatusBadge,
	StepClientBadge,
} from "./Badges.tsx";
import { StandaloneBadge, StandaloneFacts } from "./Standalone.tsx";
import { StandaloneStepFields } from "./StandaloneStepFields.tsx";
import { StepCanvas } from "./StepCanvas.tsx";
import { WorkflowCanvas } from "./WorkflowCanvas.tsx";

function fieldErrors(errors: FieldError[], field: string) {
	return errors.filter((e) => e.field === field || e.field.startsWith(`${field}.`));
}


/** Next `step-N` key that does not collide after removals (N = max existing suffix + 1). */
function nextRemoteStepKey(existingKeys: string[]): string {
	let max = 0;
	for (const key of existingKeys) {
		const match = /^step-(\d+)$/.exec(key);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `step-${max + 1}`;
}

/** Plan-preview steps only — run state lives in Client activity (ingest), not the sync mirror. */
function remoteStepsToCanvas(steps: SyncRemoteStepRow[], context: string | null): WorkflowStep[] {
	const out: WorkflowStep[] = [];
	if (context?.trim()) {
		out.push({
			stepId: "context",
			orderIndex: 0,
			description: context.trim(),
			// Context is hub-owned; the client never mirrors its status into remote_workflow_steps.
			status: "pending",
			statusAt: null,
			durationMs: null,
			retryCount: null,
			startedAt: null,
			finishedAt: null,
			judged: null,
			manualReview: false,
			hasAcceptanceCriteria: false,
			kind: "context",
			useSubagent: true,
			maxRetries: 0,
			manualRun: false,
			acceptanceCriteria: null,
			notes: [],
		});
	}
	for (const s of steps) {
		out.push({
			stepId: s.step_key,
			orderIndex: s.order_index + (context?.trim() ? 1 : 0),
			description: s.description,
			status: s.status,
			statusAt: null,
			durationMs: null,
			retryCount: 0,
			startedAt: null,
			finishedAt: null,
			judged: null,
			manualReview: s.manual_review,
			hasAcceptanceCriteria: Boolean(s.acceptance_criteria?.trim()),
			acceptanceCriteria: s.acceptance_criteria,
			...(s.kind === "standalone" ? { kind: "standalone" as const, ...remoteStandaloneSettings(s) } : { kind: "task" as const }),
			useSubagent: s.use_subagent,
			maxRetries: s.max_retries,
			recoverOnFailure: s.recover_on_failure === true,
			maxRecoveries: s.max_recoveries ?? 1,
			manualRun: false,
			notes: [],
		});
	}
	return out;
}

interface StepFormState {
	kind: NonNullable<SyncRemoteStepRow["kind"]>;
	/** What a standalone step runs with; kept while another kind is chosen, sent only with that one. */
	standalone: StandaloneSettings;
	description: string;
	acceptanceCriteria: string;
	manualReview: boolean;
	useSubagent: boolean;
	maxRetries: string;
	retryInterval: string;
	/** Failure recovery: the toggle and its budget (default 1, min 0). */
	recoverOnFailure: boolean;
	maxRecoveries: number;
}

const POLL_MS = 4000;

/** Scheduling makes the hub run the workflow unattended, so the server requires both (D22). */
const SCHEDULE_COMMAND = "workflow.set_schedule";
/** A run in progress; the server refuses to change its schedule (409 remote_workflow_busy). */
// `recovering` is a run in progress too: a Failure recovery is fixing its plan (the server refuses it as well).
// `quota_wait` is a run held back by the account's quota (the server refuses it as well).
const SCHEDULE_BUSY_STATUSES = new Set(["running", "recovering", "waiting", "paused", "quota_wait", "deleting"]);

/** Why scheduling cannot be used for `client`, or null when it can. */
function scheduleUnavailableReason(
	client: SyncClientRow | null,
	permissions: { execute: boolean; manage: boolean },
): string | null {
	if (!permissions.execute || !permissions.manage) {
		return "it needs both client.workflows.execute and client.workflows.manage.";
	}
	if (!client) return "pick a client first.";
	if (!client.capabilities?.commands?.includes(SCHEDULE_COMMAND)) {
		return "this client's Target hub does not support scheduled workflows yet — update it to schedule runs.";
	}
	return null;
}
const RUN_LIFECYCLE_COMMANDS = new Set(["workflow.start", "workflow.resume", "workflow.restart"]);

/** Start only runs pending steps; completed/failed workflows or done steps need restart. */
function computeRunAction(
	workflowStatus: string | null,
	selectedSteps: SyncRemoteStepRow[],
): "start" | "resume" | "restart" {
	const hasNonPending = selectedSteps.some((s) => s.status !== "pending");
	if (workflowStatus === "paused") return hasNonPending ? "restart" : "resume";
	if (
		workflowStatus === "completed" ||
		workflowStatus === "done" ||
		workflowStatus === "failed" ||
		hasNonPending
	) {
		return "restart";
	}
	return "start";
}

function formatSyncEventSummary(ev: SyncEventRow): string | null {
	if (ev.type === "workflow.status_changed" && typeof ev.payload.to === "string") {
		return `Workflow status → ${workflowStatusLabel(ev.payload.to)}`;
	}
	if (ev.type === "step.status_changed" && typeof ev.payload.to === "string") {
		return `${String(ev.payload.step_key ?? "step")} → ${ev.payload.to}`;
	}
	if (ev.type === "step.result" && typeof ev.payload.outcome === "string") {
		return `${String(ev.payload.step_key ?? "step")}: ${ev.payload.outcome}`;
	}
	if (ev.type === "command.ack") {
		const ackStatus = String(ev.payload.status ?? "");
		if (ackStatus === "failed") {
			const msg = (ev.payload.error as { message?: string } | undefined)?.message;
			return msg ? `Command failed — ${msg}` : "Command failed on client";
		}
		return ackStatus === "acked" ? "Command applied on client" : null;
	}
	if (ev.type === "workflow.created") return "Workflow created on client";
	return null;
}

function describeRunState({
	status,
	pendingCommands,
	stepsPendingSync,
	hasLocalId,
}: {
	status: string | null;
	pendingCommands: SyncCommand[];
	stepsPendingSync: number;
	hasLocalId: boolean;
}): { tone: "info" | "warn" | "success" | "neutral"; message: string } {
	const pendingRun = pendingCommands.find((c) => RUN_LIFECYCLE_COMMANDS.has(c.type));
	if (!hasLocalId) {
		return { tone: "warn", message: "Workflow not on the client yet — wait for workflow.create to finish syncing." };
	}
	if (stepsPendingSync > 0) {
		return {
			tone: "warn",
			message: `${stepsPendingSync} step${stepsPendingSync === 1 ? "" : "s"} still syncing — finish before starting.`,
		};
	}
	if (pendingRun) {
		const waiting = pendingRun.status === "pending" ? "queued" : "delivered to client";
		return {
			tone: "info",
			message: `${pendingRun.type.replace("workflow.", "")} ${waiting} — waiting for the client to apply it (poll ~30s).`,
		};
	}
	if (status === "recovering") {
		return { tone: "warn", message: "A step failed for good — a Failure recovery agent is fixing the plan on the client." };
	}
	// Held for quota on the client: active, not running. It resumes by itself once the quota allows.
	if (status === "quota_wait") {
		return { tone: "info", message: "Waiting for quota on the client — it resumes by itself once the quota allows." };
	}
	if (status === "running" || status === "waiting") {
		return { tone: "success", message: `Running on the client — status ${status}.` };
	}
	if (status === "completed" || status === "done") {
		return { tone: "neutral", message: "Workflow finished on the client." };
	}
	if (status === "failed") {
		return { tone: "warn", message: "Workflow failed on the client." };
	}
	return { tone: "neutral", message: "Ready to start on the client." };
}

const EMPTY_STEP: StepFormState = {
	kind: "task",
	standalone: INHERIT_ALL,
	description: "",
	acceptanceCriteria: "",
	manualReview: false,
	useSubagent: true,
	maxRetries: "0",
	retryInterval: "0",
	recoverOnFailure: false,
	maxRecoveries: DEFAULT_MAX_RECOVERIES,
};

interface WorkflowPermissions {
	create: boolean;
	addStep: boolean;
	editStep: boolean;
	manage: boolean;
	execute: boolean;
	templatesRead: boolean;
	/** `pricing.read`: gates every cost estimate. */
	pricingRead: boolean;
	tcpRead: boolean;
	rciRead: boolean;
}

interface Props {
	clients: SyncClientRow[] | null;
	workflows: SyncRemoteWorkflowRow[] | null;
	detail: SyncRemoteWorkflowDetailResponse | null;
	events: SyncEventRow[] | null;
	selectedId: string;
	onSelect: (id: string) => void;
	onRefresh: () => void;
	permissions: WorkflowPermissions;
	onOpenInActivity: (localWorkflowId: string) => void;
}

/** Operator control for server-side remote workflows — Target-like plan editor. */
export function RemoteWorkflowsPanel({
	clients,
	workflows,
	detail,
	events,
	selectedId,
	onSelect,
	onRefresh,
	permissions,
	onOpenInActivity,
}: Props) {
	const [clientId, setClientId] = useState("");
	const [agent, setAgent] = useState("");
	const [name, setName] = useState("");
	const [createContext, setCreateContext] = useState("");
	const [errors, setErrors] = useState<FieldError[]>([]);
	const [notice, setNotice] = useState<string | null>(null);
	// The quota recheck sent for one workflow (contract row S8): its remote id and command id, the send in progress, a send error.
	const [recheck, setRecheck] = useState<{ remoteId: string; commandId: string } | null>(null);
	const [recheckSending, setRecheckSending] = useState(false);
	// A send error belongs to the workflow it was sent for, so another selection does not show it.
	const [recheckError, setRecheckError] = useState<{ remoteId: string; message: string } | null>(null);
	// The last answer the lists showed for the recheck, kept once newer commands push it out of them.
	const [recheckSeen, setRecheckSeen] = useState<SyncCommand | null>(null);
	const [busy, setBusy] = useState(false);
	const [view, setView] = useState<"canvas" | "list">("canvas");
	const [contextDraft, setContextDraft] = useState("");
	const [stepForm, setStepForm] = useState<StepFormState>(EMPTY_STEP);
	const [addOpen, setAddOpen] = useState(false);
	const [editingKey, setEditingKey] = useState<string | null>(null);
	const [selectedStepKeys, setSelectedStepKeys] = useState<Set<string>>(new Set());
	const [templateId, setTemplateId] = useState("");
	const [createOpen, setCreateOpen] = useState(false);
	const [appendTemplateId, setAppendTemplateId] = useState("");
	const [tcpDraft, setTcpDraft] = useState<TcpSelection[]>([]);
	const [rciDraft, setRciDraft] = useState<ResourceSelection[]>([]);
	const [catalogError, setCatalogError] = useState<string | null>(null);
	const [createSchedule, setCreateSchedule] = useState<ScheduleDraft>(() => emptyScheduleDraft());
	const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft>(() => emptyScheduleDraft());
	const [scheduleErrors, setScheduleErrors] = useState<string[]>([]);
	const [scheduleFilter, setScheduleFilter] = useState<ScheduleFilter>(DEFAULT_SCHEDULE_FILTER);

	const activeClients = (clients ?? []).filter((c) => c.status === "active");
	const createClient = activeClients.find((c) => c.id === clientId) ?? null;
	const installedRunners = (createClient?.capabilities?.runners ?? []).filter((r) => r.installed);
	const selected = detail?.remote_workflow ?? workflows?.find((w) => w.id === selectedId) ?? null;
	const steps = detail?.steps ?? [];
	const pendingCommands = detail?.pending_commands ?? [];
	const selectedClient = activeClients.find((c) => c.id === selected?.client_id) ?? null;
	// The recheck of the selected workflow: found once the detail lists it (queued, or among the recent commands).
	const recheckSentHere = recheck != null && selected != null && recheck.remoteId === selected.id;
	const recheckListed = recheckSentHere
		? ([...(detail?.recent_commands ?? []), ...pendingCommands].find((c) => c.id === recheck.commandId) ?? null)
		: null;
	// Once the lists no longer show it, the last answer stays. A command that was still queued has no answer to show:
	// it has left the queue, so it is not pending any more.
	const recheckLastSeen = recheckSentHere && recheckSeen?.id === recheck.commandId ? recheckSeen : null;
	const recheckShown = recheckListed ?? (recheckLastSeen && !["pending", "delivered"].includes(recheckLastSeen.status) ? recheckLastSeen : null);
	// Sent, and neither listed nor seen yet: pending.
	const recheckOutcome = quotaRecheckOutcome(recheckShown, Date.now(), recheckSentHere && recheckListed == null && recheckLastSeen == null);
	const recheckErrorHere = recheckError && selected && recheckError.remoteId === selected.id ? recheckError.message : null;
	useEffect(() => {
		if (recheckListed) setRecheckSeen(recheckListed);
	}, [recheckListed]);
	// The button shows only when the hub advertises the command and the user may execute the workflow.
	const recheckAvailable = selected != null && quotaRecheckAvailable(selectedClient?.capabilities?.commands, permissions.execute);
	// One recheck at a time: while one is being sent or is queued and unanswered, no second one is sent.
	const recheckBlocked = quotaRecheckInFlight(pendingCommands, recheckSending) || recheckOutcome?.kind === "pending";
	const { data: reportedDetail, error: reportedDetailErr } = useApi<WorkflowDetailResponse>(
		selected?.local_id ? `/api/workflows/${encodeURIComponent(selected.local_id)}` : null,
		POLL_MS,
	);
	const { data: templatesData } = useApi<TemplatesResponse>(
		permissions.templatesRead ? "/api/templates" : null,
	);
	const { data: tcpsData } = useApi<TcpsResponse>(permissions.tcpRead ? "/api/tcps" : null);
	const { data: resourceSetsData } = useApi<ResourceSetsResponse>(
		permissions.rciRead ? "/api/resource-sets" : null,
	);
	const { data: seriesData } = useApi<SyncScheduleSeriesResponse>("/api/sync/schedule-series", POLL_MS);
	const allSeries = seriesData?.series ?? [];
	const seriesById = useMemo(() => new Map(allSeries.map((s) => [s.id, s])), [allSeries]);
	const visibleWorkflows = filterRemoteWorkflows(workflows ?? [], scheduleFilter);
	const selectedSeries = seriesData?.series.find((s) => s.id === selected?.series_id) ?? null;
	const liveSeries = selectedSeries && selectedSeries.state !== "cancelled" ? selectedSeries : null;
	const createScheduleReason = scheduleUnavailableReason(createClient, permissions);
	const selectedScheduleReason =
		scheduleUnavailableReason(selectedClient, permissions) ??
		(selected && SCHEDULE_BUSY_STATUSES.has(selected.status ?? "")
			? `this workflow is ${workflowStatusLabel(selected.status)}; its schedule can be changed once the run is over.`
			: null);
	const tcpDirty = selected != null && !sameTcpSelections(tcpDraft, selected.tcp_selections ?? []);
	const rciDirty = selected != null && !sameResourceSelections(rciDraft, selected.resource_selections ?? []);
	const scheduleBaseline = liveSeries ? draftFromSeries(liveSeries) : { ...emptyScheduleDraft(), enabled: true };
	const scheduleDirty = JSON.stringify(scheduleDraft) !== JSON.stringify(scheduleBaseline);
	const contextDirty = contextDraft !== "" && contextDraft.trim() !== (selected?.conversation_context ?? "").trim();
	const savedContext = (selected?.conversation_context ?? "").trim();
	const contextSummary = savedContext ? (savedContext.length > 60 ? `${savedContext.slice(0, 60)}…` : savedContext) : "Empty";
	const templates = templatesData?.templates ?? [];
	// What the create form would run: the picked template's step count is the
	// best guess at the new workflow's size (only when a template is chosen).
	const createEstimateQuery: EstimateQuery = {};
	if (templateId) createEstimateQuery.templateId = templateId;
	if (agent) createEstimateQuery.agent = agent;
	const templateSteps = templates.find((t) => t.id === templateId)?.steps.length ?? 0;
	if (templateId && templateSteps > 0) createEstimateQuery.steps = templateSteps;
	const tcps = tcpsData?.tcps ?? [];
	const resourceSets = resourceSetsData?.resourceSets ?? [];
	const canSaveTcps = permissions.manage && permissions.tcpRead;
	const canSaveRci = permissions.manage && permissions.rciRead;
	// What a step form needs to know about the hub: whether it runs standalone steps, and with which agents and models.
	const standaloneReason = standaloneUnsupportedReason(selectedClient);
	const standaloneRunners = (selectedClient?.capabilities?.runners ?? []).filter((r) => r.installed).map((r) => r.id);
	const standaloneModels = suggestedModels([
		...steps.map((s) => s.standalone_model),
		...(reportedDetail?.usage?.sessions ?? []).map((u) => u.model),
		...(reportedDetail?.usage?.standaloneSessions ?? []).map((u) => u.model),
	]);
	// A template with a standalone step can't go to a hub that does not run them.
	const createTemplateReason = templateUnsupportedReason(templates.find((t) => t.id === templateId), createClient);
	const appendTemplateReason = templateUnsupportedReason(templates.find((t) => t.id === appendTemplateId), selectedClient);
	const errorText = errors.map((e) => e.message).join(" · ");
	const canvasSteps = useMemo(
		() => remoteStepsToCanvas(steps, selected?.conversation_context ?? null),
		[steps, selected?.conversation_context],
	);

	// Re-seed when the workflow or server-side run selection changes — not on every poll refresh.
	const stepPlanSignature = useMemo(
		() => steps.map((s) => `${s.step_key}:${s.run_selected ? 1 : 0}`).join("\0"),
		[steps],
	);
	useEffect(() => {
		setSelectedStepKeys(
			new Set(steps.filter((s) => s.run_selected !== false).map((s) => s.step_key)),
		);
	}, [selectedId, stepPlanSignature]);

	useEffect(() => {
		setTcpDraft(selected?.tcp_selections ?? []);
		setRciDraft(selected?.resource_selections ?? []);
		setAppendTemplateId("");
		setCatalogError(null);
		setScheduleErrors([]);
		// What was being written belongs to the workflow left behind. Step keys repeat from one
		// workflow to another, so an open editor would otherwise save over a step of the new one.
		setAddOpen(false);
		setEditingKey(null);
		setStepForm(EMPTY_STEP);
		setContextDraft("");
		setErrors([]);
	}, [selectedId]);

	// Re-seed from the stored series when the workflow or its series changes — not on every poll refresh.
	const seriesSignature = liveSeries
		? `${liveSeries.id}:${liveSeries.updated_at}`
		: (selected?.series_id ?? "none");
	useEffect(() => {
		setScheduleDraft(liveSeries ? draftFromSeries(liveSeries) : { ...emptyScheduleDraft(), enabled: true });
	}, [selectedId, seriesSignature]);

	const selectedStepKeysList = useMemo(() => [...selectedStepKeys], [selectedStepKeys]);
	const allStepsSelected = steps.length > 0 && selectedStepKeys.size === steps.length;
	const persistRunSelection = useCallback(
		async (keys: string[]) => {
			if (!selected || !permissions.manage) return;
			await updateRemoteStepRunSelection(selected.id, keys);
		},
		[selected, permissions.manage],
	);

	const toggleStepKey = useCallback(
		(stepKey: string) => {
			setSelectedStepKeys((prev) => {
				const next = new Set(prev);
				if (next.has(stepKey)) next.delete(stepKey);
				else next.add(stepKey);
				void persistRunSelection([...next]);
				return next;
			});
		},
		[persistRunSelection],
	);
	const toggleAllStepKeys = useCallback(() => {
		const next = allStepsSelected ? new Set<string>() : new Set(steps.map((s) => s.step_key));
		setSelectedStepKeys(next);
		void persistRunSelection([...next]);
	}, [allStepsSelected, steps, persistRunSelection]);

	const runPayload = useCallback(() => ({ step_keys: selectedStepKeysList }), [selectedStepKeysList]);

	const onCreate = useCallback(
		async (e: FormEvent) => {
			e.preventDefault();
			setBusy(true);
			setErrors([]);
			setNotice(null);
			try {
				const body: {
					client_id: string;
					name: string;
					conversation_context?: string;
					agent?: string;
					template_id?: string;
					schedule?: ScheduleBody;
				} = {
					client_id: clientId,
					name,
				};
				const ctx = createContext.trim();
				if (ctx) body.conversation_context = ctx;
				if (agent) body.agent = agent;
				if (templateId) body.template_id = templateId;
				if (createSchedule.enabled && !createScheduleReason) {
					const schedule = draftToBody(createSchedule);
					if (!schedule) {
						setErrors([{ field: "schedule", code: "invalid", message: "Complete the schedule before creating." }]);
						return;
					}
					body.schedule = schedule;
				}
				const res = await createRemoteWorkflow(body);
				if (!res.ok) {
					setErrors(res.errors);
					return;
				}
				const agentLabel = res.data.remote_workflow.agent ?? agent ?? "client default";
				const fromTemplate = templateId
					? ` from template “${templates.find((t) => t.id === templateId)?.name ?? templateId}”`
					: "";
				setNotice(
					`Created “${res.data.remote_workflow.name}” (${agentLabel}, docker)${fromTemplate} — workflow.create queued${res.data.series ? " and scheduled" : ""}.`,
				);
				setName("");
				setCreateContext("");
				setAgent("");
				setTemplateId("");
				setCreateSchedule(emptyScheduleDraft());
				setCreateOpen(false);
				onSelect(res.data.remote_workflow.id);
				onRefresh();
			} finally {
				setBusy(false);
			}
		},
		[clientId, name, agent, createContext, templateId, templates, createSchedule, createScheduleReason, onRefresh, onSelect],
	);

	/** Queue a command. Resolves to whether the server took it; when not, `errors` says why. */
	// Ask the client to recheck the selected workflow's quota wait now. The same addressing and payload as
	// workflow.resume (contract row S3): the remote workflow's commands endpoint, with its step_keys. A send that
	// is refused (409, 403) shows its reason.
	const sendRecheck = useCallback(async () => {
		if (!selected || recheckBlocked) return;
		setRecheckSending(true);
		setRecheckError(null);
		try {
			const res = await enqueueRemoteCommand(selected.id, { type: QUOTA_RECHECK_COMMAND, payload: runPayload() });
			if (!res.ok) {
				setRecheckError({ remoteId: selected.id, message: res.errors[0]?.message ?? "The recheck was refused." });
				return;
			}
			setRecheck({ remoteId: selected.id, commandId: res.command.id });
			onRefresh();
		} finally {
			setRecheckSending(false);
		}
	}, [selected, recheckBlocked, runPayload, onRefresh]);

	// No quota wait is left to recheck (no_quota_wait): the workflow has changed, so the detail is loaded again, once.
	const noWaitCommandId = recheckOutcome?.kind === "no_quota_wait" ? (recheck?.commandId ?? null) : null;
	useEffect(() => {
		if (noWaitCommandId) onRefresh();
	}, [noWaitCommandId]);

	const runCommand = useCallback(
		async (type: string, payload: Record<string, unknown> = {}): Promise<boolean> => {
			if (!selected) return false;
			setBusy(true);
			setNotice(null);
			setErrors([]);
			try {
				const res = await enqueueRemoteCommand(selected.id, { type, payload });
				if (!res.ok) {
					setErrors(res.errors);
					return false;
				}
				setNotice(`Queued ${type} (sequence ${res.command.sequence}).`);
				onRefresh();
				return true;
			} finally {
				setBusy(false);
			}
		},
		[selected, onRefresh],
	);

	const onDelete = useCallback(async () => {
		if (!selected) return;
		const label = selected.name ?? shortId(selected.id);
		if (
			!window.confirm(
				`Delete remote workflow “${label}”? This queues workflow.delete on the client and marks the workflow as deleting.`,
			)
		) {
			return;
		}
		setBusy(true);
		setNotice(null);
		setErrors([]);
		try {
			const res = await deleteRemoteWorkflow(selected.id);
			if (!res.ok) {
				setNotice(res.error);
				return;
			}
			setNotice(
				`Delete queued (workflow.delete, sequence ${res.command.sequence}). It will disappear from the list once the client confirms.`,
			);
			onSelect("");
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, onRefresh, onSelect]);

	const onSaveSchedule = useCallback(async () => {
		if (!selected) return;
		const schedule = draftToBody(scheduleDraft);
		if (!schedule) {
			setScheduleErrors(["Complete the schedule before saving."]);
			return;
		}
		setBusy(true);
		setNotice(null);
		setScheduleErrors([]);
		try {
			const res = await setRemoteWorkflowSchedule(selected.id, schedule);
			if (!res.ok) {
				setScheduleErrors(res.errors.map((e) => (e.code === "remote_workflow_busy" ? "This workflow is running; try again once the run is over." : e.message)));
				return;
			}
			setNotice(`Schedule saved — ${describeSchedule(schedule.spec, schedule.timezone)} (workflow.set_schedule queued).`);
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, scheduleDraft, onRefresh]);

	const onCancelSchedule = useCallback(async () => {
		if (!selected) return;
		if (!window.confirm(`Cancel the schedule of “${selected.name ?? shortId(selected.id)}”? Runs already started are not affected.`)) return;
		setBusy(true);
		setNotice(null);
		setScheduleErrors([]);
		try {
			const res = await cancelRemoteWorkflowSchedule(selected.id);
			if (!res.ok) {
				setScheduleErrors(res.errors.map((e) => e.message));
				return;
			}
			setNotice("Schedule cancelled (workflow.cancel_schedule queued).");
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, onRefresh]);

	const onAppendTemplate = useCallback(async () => {
		if (!selected || !appendTemplateId) return;
		setBusy(true);
		setNotice(null);
		setErrors([]);
		setCatalogError(null);
		try {
			const res = await appendRemoteTemplate(selected.id, appendTemplateId);
			if (!res.ok) {
				setErrors(res.errors);
				setCatalogError(res.errors[0]?.message ?? "Could not append template.");
				return;
			}
			const label = templates.find((t) => t.id === appendTemplateId)?.name ?? appendTemplateId;
			setNotice(`Appended steps from “${label}” — step.add queued.`);
			setAppendTemplateId("");
			setTcpDraft(res.data.remote_workflow.tcp_selections ?? []);
			setRciDraft(res.data.remote_workflow.resource_selections ?? []);
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, appendTemplateId, templates, onRefresh]);

	const onSaveTcps = useCallback(async () => {
		if (!selected) return;
		setBusy(true);
		setCatalogError(null);
		setNotice(null);
		try {
			const res = await setRemoteWorkflowTcps(selected.id, tcpDraft);
			if (!res.ok) {
				setCatalogError(res.error);
				return;
			}
			setTcpDraft(res.remote_workflow.tcp_selections ?? tcpDraft);
			setNotice("TCP selection saved and queued for the client.");
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, tcpDraft, onRefresh]);

	const onSaveRci = useCallback(async () => {
		if (!selected) return;
		setBusy(true);
		setCatalogError(null);
		setNotice(null);
		try {
			const res = await setRemoteWorkflowResourceSets(selected.id, rciDraft);
			if (!res.ok) {
				setCatalogError(res.error);
				return;
			}
			setRciDraft(res.remote_workflow.resource_selections ?? rciDraft);
			setNotice("RCI selection saved and queued for the client.");
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, rciDraft, onRefresh]);

	const saveContext = useCallback(async () => {
		if (!selected) return;
		setBusy(true);
		setNotice(null);
		try {
			const res = await updateRemoteWorkflowContext(selected.id, contextDraft.trim());
			if (!res.ok) {
				setNotice(res.error);
				return;
			}
			setNotice("Conversation context saved and queued for the client.");
			onRefresh();
		} finally {
			setBusy(false);
		}
	}, [selected, contextDraft, onRefresh]);

	const buildStepPayload = (stepKey: string, form: StepFormState, stored: SyncRemoteStepRow | null) => {
		const maxRetries = Math.max(0, Number.parseInt(form.maxRetries, 10) || 0);
		const intervalEnabled = maxRetries > 1;
		return {
			step_key: stepKey,
			description: form.description.trim(),
			acceptance_criteria: form.acceptanceCriteria.trim() || undefined,
			manual_review: form.manualReview,
			// The kind, its standalone settings and the subagent (never one for a standalone step).
			...remoteStepKindPayload(form, stored),
			max_retries: maxRetries,
			retry_interval_seconds: intervalEnabled
				? Math.max(0, Number.parseInt(form.retryInterval, 10) || 0)
				: 0,
			// Failure recovery: the form always shows the step's values, so both are sent.
			recover_on_failure: form.recoverOnFailure,
			max_recoveries: Math.max(0, Math.floor(form.maxRecoveries)),
		};
	};

	const onAddStep = useCallback(
		async (e: FormEvent) => {
			e.preventDefault();
			if (!selected || !stepForm.description.trim()) return;
			const stepKey = nextRemoteStepKey(steps.map((s) => s.step_key));
			// Refused: the form stays open with what was written, and says why.
			if (!(await runCommand("step.add", buildStepPayload(stepKey, stepForm, null)))) return;
			setStepForm(EMPTY_STEP);
			setAddOpen(false);
		},
		[runCommand, selected, stepForm, steps],
	);

	const onSaveStepEdit = useCallback(
		async (step: SyncRemoteStepRow, form: StepFormState) => {
			if (!(await runCommand("step.edit", buildStepPayload(step.step_key, form, step)))) return;
			setEditingKey(null);
		},
		[runCommand],
	);

	const intervalEnabled = (Number.parseInt(stepForm.maxRetries, 10) || 0) > 1;
	const selectedStepsPendingSync = selected
		? countStepsPendingSync(steps, Boolean(selected.local_id))
		: 0;
	// Any active status (running, recovering, waiting, paused) is a run the client is still on.
	const isRunningOnClient = isActiveWorkflowStatus(selected?.status) && selected?.status !== "paused";
	const pendingRunCommand = pendingCommands.some((c) => RUN_LIFECYCLE_COMMANDS.has(c.type));
	const selectedStepsForRun = steps.filter((s) => selectedStepKeys.has(s.step_key));
	const runAction = selected ? computeRunAction(selected.status, selectedStepsForRun) : "start";
	const runLabels = { start: "Start", resume: "Resume", restart: "Restart" } as const;
	const runState = selected
		? describeRunState({
				status: selected.status,
				pendingCommands,
				stepsPendingSync: selectedStepsPendingSync,
				hasLocalId: Boolean(selected.local_id),
			})
		: null;
	const startDisabled =
		busy ||
		!selected?.local_id ||
		selectedStepsPendingSync > 0 ||
		isRunningOnClient ||
		pendingRunCommand ||
		selectedStepKeys.size === 0 ||
		steps.length === 0;
	const agentTitle = !clientId
		? "Pick a client first"
		: installedRunners.length === 0
			? "Waiting for the client to report installed agents (next heartbeat)"
			: "Agent CLI that will run this workflow on the client";
	const clientError = fieldErrors(errors, "client_id")[0]?.message;
	const agentError = fieldErrors(errors, "agent")[0]?.message;
	const nameError = fieldErrors(errors, "name")[0]?.message;
	const templateError = createTemplateReason ?? fieldErrors(errors, "template_id")[0]?.message;
	const formError = fieldErrors(errors, "_")[0]?.message;

	return (
		<div className="sync-remote">
			{permissions.create ? (
				<div className="sync-remote-toolbar">
					<button type="button" className="btn btn--on" onClick={() => setCreateOpen(true)}>
						+ New remote workflow
					</button>
				</div>
			) : null}
			<Modal
				open={createOpen && permissions.create}
				title="New remote workflow"
				description="Creates a remote workflow on the chosen client. Its steps then run in order on that machine."
				onClose={() => setCreateOpen(false)}
				footer={
					<>
						<button type="button" className="btn" onClick={() => setCreateOpen(false)} disabled={busy}>
							Cancel
						</button>
						<button
							type="submit"
							form="create-remote-workflow"
							className="btn btn--on"
							disabled={
								busy ||
								activeClients.length === 0 ||
								(installedRunners.length > 0 && !agent) ||
								createTemplateReason !== null
							}
						>
							Create remote workflow
						</button>
					</>
				}
			>
				<form id="create-remote-workflow" className="sync-create" onSubmit={(e) => void onCreate(e)}>
					<fieldset className="sync-create-group">
						<legend>Where it runs</legend>
						<Field
							label="Client"
							required
							hint="The Target hub that will own this workflow."
							{...(clientError ? { error: clientError } : {})}
						>
							{(props) => (
								<select
									{...props}
									className="select"
									required
									value={clientId}
									onChange={(e) => {
										const nextClientId = e.target.value;
										setClientId(nextClientId);
										const nextClient = activeClients.find((c) => c.id === nextClientId);
										const nextRunners = (nextClient?.capabilities?.runners ?? []).filter((r) => r.installed);
										setAgent(nextRunners[0]?.id ?? "");
									}}
								>
									<option value="">Select client…</option>
									{activeClients.map((c) => (
										<option key={c.id} value={c.id}>
											{c.name || shortId(c.id)}
											{c.availability ? ` · ${c.availability}` : ""}
										</option>
									))}
								</select>
							)}
						</Field>
						<Field
							label="Agent"
							required={installedRunners.length > 0}
							hint={agentTitle}
							{...(agentError ? { error: agentError } : {})}
						>
							{(props) => (
								<select
									{...props}
									className="select"
									required={installedRunners.length > 0}
									disabled={!clientId || installedRunners.length === 0}
									value={agent}
									onChange={(e) => setAgent(e.target.value)}
									title={agentTitle}
								>
									<option value="">
										{!clientId
											? "Agent…"
											: installedRunners.length === 0
												? "No agents reported yet"
												: "Select agent…"}
									</option>
									{installedRunners.map((r) => (
										<option key={r.id} value={r.id}>
											{runnerLabel(r.id)}
										</option>
									))}
								</select>
							)}
						</Field>
						<p className="hint">
							Remote workflows always run in the <strong>docker</strong> sandbox on the client. The agent list
							comes from the client heartbeat — only installed CLIs are selectable.
						</p>
					</fieldset>
					<fieldset className="sync-create-group">
						<legend>What it does</legend>
						<Field
							label="Name"
							required
							hint="Shown in this list and on the client. Pick something an operator can recognise later."
							{...(nameError ? { error: nameError } : {})}
						>
							{(props) => (
								<input
									{...props}
									className="input"
									required
									placeholder="e.g. release-notes"
									value={name}
									onChange={(e) => setName(e.target.value)}
								/>
							)}
						</Field>
						{permissions.templatesRead ? (
							<Field
								label="Start from template"
								hint="Optional — seeds the workflow with the template's steps and merged TCP/RCI selections."
								{...(templateError ? { error: templateError } : {})}
							>
								{(props) => (
									<select
										{...props}
										className="select"
										value={templateId}
										onChange={(e) => setTemplateId(e.target.value)}
									>
										<option value="">No template — start empty</option>
										{templates.map((template) => (
											<option key={template.id} value={template.id}>
												{template.name} ({template.steps.length} step{template.steps.length === 1 ? "" : "s"})
											</option>
										))}
									</select>
								)}
							</Field>
						) : null}
						<EstimateBadge enabled={permissions.pricingRead} query={createEstimateQuery} />
						<Field
							label="Conversation context"
							hint="Optional. Delivered before every step on the client — same as a Target hub conversation context."
						>
							{(props) => (
								<textarea
									{...props}
									className="input sync-context-input"
									rows={3}
									placeholder="Background that applies to every step of this workflow…"
									value={createContext}
									onChange={(e) => setCreateContext(e.target.value)}
								/>
							)}
						</Field>
					</fieldset>
					{permissions.execute && permissions.manage ? (
						<fieldset className="sync-create-group">
							<legend>When it runs</legend>
							<ScheduleEditor
								value={createSchedule}
								onChange={setCreateSchedule}
								disabledReason={createScheduleReason}
								serverErrors={fieldErrors(errors, "schedule").map((e) => e.message)}
								estimate={{ enabled: permissions.pricingRead, query: createEstimateQuery }}
							/>
						</fieldset>
					) : null}
					{formError ? (
						<p className="msg msg--error" role="alert">
							{formError}
						</p>
					) : null}
				</form>
			</Modal>
			{notice ? <div className="panel-note">{notice}</div> : null}
			{permissions.create && activeClients.length === 0 && clients ? (
				<div className="empty">Register a sync client before creating remote workflows.</div>
			) : null}

			{!workflows ? (
				<div className="empty">Loading remote workflows…</div>
			) : workflows.length === 0 ? (
				<div className="empty">No remote workflows yet.</div>
			) : (
				<>
				<ScheduleFilterBar value={scheduleFilter} onChange={setScheduleFilter} />
				{visibleWorkflows.length === 0 ? (
					<div className="empty">No remote workflows match this filter.</div>
				) : (
				<div className="table-scroll">
				<table>
					<thead>
						<tr>
							<th>Name</th>
							<th>Client</th>
							<th>Steps</th>
							<th>Agent</th>
							<th>Sandbox</th>
							<th>Status</th>
							<th>Client sync</th>
							<th>Created</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{visibleWorkflows.map((w) => (
							<tr key={w.id} className={selectedId === w.id ? "sync-row--selected" : ""}>
								<td>
									{w.name || <span className="badge badge--neutral">unnamed</span>}
									<ScheduleBadges workflow={w} series={w.series_id ? seriesById.get(w.series_id) : null} />
								</td>
								<td className="mono" title={w.client_id}>
									{shortId(w.client_id)}
								</td>
								<td className="mono">{w.step_count ?? 0}</td>
								<td>
									<AgentBadge agent={w.agent} />
								</td>
								<td>
									<SandboxBadge sandbox={w.sandbox ?? "docker"} image={null} />
								</td>
								<td>
									<StatusBadge status={w.status} />
								</td>
								<td>
									<ClientSyncBadge localId={w.local_id} stepsPendingSync={w.steps_pending_sync ?? 0} />
									{w.local_id ? (
										<span className="mono hint sync-local-id" title={w.local_id}>
											{shortId(w.local_id)}
										</span>
									) : null}
								</td>
								<td className="mono">{timeAgo(w.created_at)}</td>
								<td>
									<button type="button" className="btn btn--sm" onClick={() => onSelect(w.id)}>
										Open
									</button>
								</td>
							</tr>
						))}
					</tbody>
				</table>
				</div>
				)}
				{allSeries.length > 0 ? (
					<div className="series-list">
						<h4>Scheduled series</h4>
						{allSeries.map((series) => (
							<SeriesView key={series.id} series={series} selectedId={selectedId} onOpen={onSelect} />
						))}
					</div>
				) : null}
				</>
			)}

			{selected ? (
				<div className="sync-control sync-control--editor">
					<header className="sync-detail-head">
						<div className="sync-detail-head__main">
							<div className="sync-detail-head__title">
								<h3 title={selected.name ?? shortId(selected.id)}>{selected.name ?? shortId(selected.id)}</h3>
								<StatusBadge status={selected.status} />
								<ClientSyncBadge localId={selected.local_id} stepsPendingSync={selectedStepsPendingSync} />
							</div>
							<div className="sync-detail-head__meta">
								<span>{selected.agent}</span>
								<span>{selected.sandbox ?? "docker"}</span>
								<span>{steps.length} step{steps.length === 1 ? "" : "s"}</span>
								{selected.local_id ? (
									<span className="mono" title={selected.local_id}>
										local {shortId(selected.local_id)}
									</span>
								) : null}
								<ScheduleBadges workflow={selected} series={selected.series_id ? seriesById.get(selected.series_id) : null} />
							</div>
						</div>
						<div className="sync-control-actions">
							{permissions.execute ? (
								<button
									type="button"
									className="btn btn--sm btn--on"
									disabled={startDisabled}
									title={
										selectedStepKeys.size === 0
											? "Select at least one step to run"
											: pendingRunCommand
												? "Run command already queued or in flight"
												: isRunningOnClient
													? "Workflow is already running on the client"
													: runAction === "restart"
														? "Restart resets the selected steps and runs them again"
														: undefined
									}
									onClick={() => void runCommand(`workflow.${runAction}`, runPayload())}
								>
									{pendingRunCommand
										? "Run queued…"
										: isRunningOnClient
											? runInFlightLabel(selected?.status)
											: `${runLabels[runAction]}${selectedStepKeys.size > 0 ? ` (${selectedStepKeys.size})` : ""}`}
								</button>
							) : null}
							{permissions.manage ? (
								<button
									type="button"
									className="btn btn--sm"
									disabled={busy || !isRunningOnClient}
									onClick={() => void runCommand("workflow.pause")}
								>
									Pause
								</button>
							) : null}
							{permissions.manage ? (
								<button
									type="button"
									className="btn btn--sm btn--danger sync-control-actions__delete"
									disabled={busy || selected.status === "deleting"}
									onClick={() => void onDelete()}
								>
									Delete
								</button>
							) : null}
						</div>
					</header>

					<QuotaWaitPanel wait={selected.quotaWait}>
						{recheckAvailable ? (
							<button
								type="button"
								className="btn btn--sm"
								disabled={recheckBlocked}
								title={recheckBlocked ? "A recheck is already queued for this workflow" : "Ask the client to check the quota now"}
								onClick={() => void sendRecheck()}
							>
								{recheckSending ? "Sending…" : "Recheck now"}
							</button>
						) : null}
					</QuotaWaitPanel>
					{/* Outside the panel: the answer stays visible after the wait clears and the panel goes. */}
					{recheckOutcome || recheckErrorHere ? (
						<div className="quota-wait__status">
							{recheckOutcome ? (
								<span className="quota-wait__outcome" role="status">
									{recheckOutcome.text}
								</span>
							) : null}
							{recheckErrorHere ? <span className="err">{recheckErrorHere}</span> : null}
						</div>
					) : null}

					{runState ? (
						<div className={`sync-run-banner sync-run-banner--${runState.tone}`} role="status">
							{runState.message}
							{selectedClient?.availability ? (
								<span className="sync-run-banner__meta">
									Client {selectedClient.name || shortId(selectedClient.id)} · {selectedClient.availability}
								</span>
							) : null}
						</div>
					) : null}

					{steps.length > 0 ? (
						<p className="hint sync-step-run-hint">
							{selectedStepKeys.size} of {steps.length} step{steps.length === 1 ? "" : "s"} selected.
							{runAction === "restart"
								? " Completed steps are re-run with Restart (resets and executes again)."
								: " Start runs pending steps only — same as the Target hub."}
						</p>
					) : null}

					{permissions.addStep && permissions.templatesRead ? (
						<CollapsibleSection
							id="append-template"
							title="Append a template's steps"
							summary={appendTemplateId ? templates.find((t) => t.id === appendTemplateId)?.name : undefined}
						>
							<div className="sync-create-row">
								<Field
									label="Template"
									hint="Adds every step from a server catalog template. TCP and RCI selections are merged into this workflow."
									{...(appendTemplateReason ? { error: appendTemplateReason } : {})}
								>
									{(props) => (
										<select
											{...props}
											className="select"
											value={appendTemplateId}
											onChange={(e) => setAppendTemplateId(e.target.value)}
											disabled={busy}
										>
											<option value="">Select a template…</option>
											{templates.map((template) => (
												<option key={template.id} value={template.id}>
													{template.name} ({template.steps.length} step{template.steps.length === 1 ? "" : "s"})
												</option>
											))}
										</select>
									)}
								</Field>
								<button
									type="button"
									className="btn btn--sm btn--on"
									disabled={busy || !appendTemplateId || appendTemplateReason !== null}
									onClick={() => void onAppendTemplate()}
								>
									Append template
								</button>
							</div>
						</CollapsibleSection>
					) : null}

					{permissions.execute && permissions.manage ? (
						<CollapsibleSection
							id="schedule"
							aria-label="Schedule"
							title="Schedule"
							dirty={scheduleDirty}
							summary={
								<>
									{liveSeries ? describeSchedule(liveSeries.spec, liveSeries.timezone) : "Not scheduled"}
									{liveSeries ? (
										<span className={`badge badge--${liveSeries.state === "broken" ? "danger" : "neutral"}`}>
											{liveSeries.state}
										</span>
									) : null}
								</>
							}
						>
							{liveSeries ? (
								<p className="hint">
									{describeSchedule(liveSeries.spec, liveSeries.timezone)}
									{selected.next_run_at
										? ` · next run ${formatInZone(new Date(selected.next_run_at), liveSeries.timezone)}`
										: ""}
								</p>
							) : (
								<p className="hint">Not scheduled. Each run is its own workflow, cloned from this one.</p>
							)}
							<ScheduleEditor
								value={scheduleDraft}
								onChange={setScheduleDraft}
								showToggle={false}
								disabledReason={selectedScheduleReason}
								serverErrors={scheduleErrors}
								estimate={{
									enabled: permissions.pricingRead,
									query: {
										...(selected?.agent ? { agent: selected.agent } : {}),
										...(steps.length > 0 ? { steps: steps.length } : {}),
									},
								}}
							/>
							{selectedScheduleReason == null ? (
								<div className="sync-schedule-actions">
									<button
										type="button"
										className="btn btn--sm btn--on"
										disabled={busy || draftToBody(scheduleDraft) == null}
										onClick={() => void onSaveSchedule()}
									>
										{liveSeries ? "Save schedule" : "Schedule"}
									</button>
									{liveSeries ? (
										<button
											type="button"
											className="btn btn--sm btn--danger"
											disabled={busy}
											onClick={() => void onCancelSchedule()}
										>
											Cancel schedule
										</button>
									) : null}
								</div>
							) : liveSeries ? (
								<div className="sync-schedule-actions">
									<button type="button" className="btn btn--sm btn--danger" disabled title={selectedScheduleReason}>
										Cancel schedule
									</button>
								</div>
							) : null}
						</CollapsibleSection>
					) : null}

					<CollapsibleSection
						id="tcp"
						title="TCP"
						dirty={tcpDirty}
						summary={`${tcpDraft.length} pack${tcpDraft.length === 1 ? "" : "s"} selected`}
						actions={
							canSaveTcps ? (
								<button
									type="button"
									className="btn btn--sm btn--on"
									disabled={busy || !tcpDirty}
									onClick={() => void onSaveTcps()}
								>
									Save TCP selection
								</button>
							) : null
						}
					>
						<p className="hint">
							Attach server catalog TCP packs. Whole packs or individual tools are pushed to the client.
						</p>
						{permissions.tcpRead ? (
							<TcpSelectionEditor
								tcps={tcps}
								selections={tcpDraft}
								disabled={!canSaveTcps || busy}
								onChange={setTcpDraft}
							/>
						) : (
							<p className="hint">Needs tcp-tools.read to list server TCP packs.</p>
						)}
						{!canSaveTcps && permissions.tcpRead ? (
							<p className="hint">Saving TCP selections needs client.workflows.manage.</p>
						) : null}
					</CollapsibleSection>

					<CollapsibleSection
						id="rci"
						title="RCI"
						dirty={rciDirty}
						summary={`${rciDraft.length} resource set${rciDraft.length === 1 ? "" : "s"} selected`}
						actions={
							canSaveRci ? (
								<button
									type="button"
									className="btn btn--sm btn--on"
									disabled={busy || !rciDirty}
									onClick={() => void onSaveRci()}
								>
									Save RCI selection
								</button>
							) : null
						}
					>
						<p className="hint">
							Attach server catalog resource sets. Whole sets or individual resources are pushed to the client.
						</p>
						{permissions.rciRead ? (
							<ResourceSelectionEditor
								resourceSets={resourceSets}
								selections={rciDraft}
								disabled={!canSaveRci || busy}
								onChange={setRciDraft}
							/>
						) : (
							<p className="hint">Needs rci.read to list server resource sets.</p>
						)}
						{!canSaveRci && permissions.rciRead ? (
							<p className="hint">Saving RCI selections needs client.workflows.manage.</p>
						) : null}
					</CollapsibleSection>

					{catalogError ? <div className="err">{catalogError}</div> : null}

					<CollapsibleSection
						id="context"
						title="Conversation context"
						dirty={contextDirty}
						summary={contextSummary}
						actions={
							permissions.manage ? (
								<button
									type="button"
									className="btn btn--sm btn--on"
									disabled={busy}
									onClick={() => void saveContext()}
								>
									Save context
								</button>
							) : null
						}
					>
						<p className="hint">Delivered before every step — same as Target hub.</p>
						<textarea
							className="input sync-context-input"
							rows={4}
							value={contextDraft || selected.conversation_context || ""}
							onChange={(e) => setContextDraft(e.target.value)}
							placeholder="Background for every step…"
							disabled={!permissions.manage}
							readOnly={!permissions.manage}
						/>
					</CollapsibleSection>

					{selected.local_id ? (
						<p className="hint sync-plan-live-hint">
							Live canvas and step status are in <strong>Client activity</strong> below — this panel is
							for editing the plan and sending commands.
						</p>
					) : (
						<>
							<div className="wf-view-switch">
								<button
									type="button"
									className={`btn btn--sm${view === "canvas" ? " btn--on" : ""}`}
									onClick={() => setView("canvas")}
								>
									Canvas
								</button>
								<button
									type="button"
									className={`btn btn--sm${view === "list" ? " btn--on" : ""}`}
									onClick={() => setView("list")}
								>
									List
								</button>
							</div>

							{view === "list" ? (
								<StepCanvas steps={canvasSteps} planMode />
							) : steps.length > 0 || selected.conversation_context ? (
								<WorkflowCanvas steps={canvasSteps} planMode />
							) : (
								<div className="empty">Add steps below to see the workflow plan preview.</div>
							)}
						</>
					)}

					<section className="sync-section">
						<div className="sync-section-head">
							<h4>Steps</h4>
							<div className="sync-section-head-actions">
								{steps.length > 0 && (permissions.execute || permissions.manage) ? (
									<label className="sync-step-select-all">
										<input
											type="checkbox"
											checked={allStepsSelected}
											onChange={() => toggleAllStepKeys()}
										/>
										Run all
									</label>
								) : null}
								{permissions.addStep && !addOpen ? (
									<button
										type="button"
										className="btn btn--sm btn--on"
										onClick={() => {
											setErrors([]);
											setEditingKey(null);
											setStepForm(EMPTY_STEP);
											setAddOpen(true);
										}}
									>
										+ Add step
									</button>
								) : null}
							</div>
						</div>

						{permissions.addStep && addOpen ? (
							<StepEditorForm
								form={stepForm}
								setForm={setStepForm}
								intervalEnabled={intervalEnabled}
								busy={busy}
								onSubmit={(e) => void onAddStep(e)}
								onCancel={() => {
									setErrors([]);
									setAddOpen(false);
									setStepForm(EMPTY_STEP);
								}}
								submitLabel="Add step"
								error={errorText}
								stored={null}
								standaloneReason={standaloneReason}
								runners={standaloneRunners}
								models={standaloneModels}
							/>
						) : null}

						<ol className="sync-step-plan">
							{steps.map((step, idx) => (
								<li
									key={step.step_key}
									className={`sync-step-plan__item${selectedStepKeys.has(step.step_key) ? " sync-step-plan__item--selected" : ""}`}
								>
									<div className="sync-step-plan__head">
										{permissions.execute || permissions.manage ? (
											<label className="sync-step-run-check" title="Include this step when Start/Resume/Restart runs">
												<input
													type="checkbox"
													checked={selectedStepKeys.has(step.step_key)}
													onChange={() => toggleStepKey(step.step_key)}
												/>
											</label>
										) : null}
										<span className="sync-step-plan__index">{idx + 1}</span>
										<span className="sync-step-plan__title">{step.description}</span>
										<StepClientBadge
											status={step.status}
											workflowOnClient={Boolean(selected.local_id)}
											onClient={step.on_client}
											showRunStatus={!selected.local_id}
										/>
										<div className="sync-step-plan__actions">
											{permissions.manage ? (
												<>
													<button
														type="button"
														className="btn btn--sm"
														disabled={busy || idx === 0}
														onClick={() => void runCommand("step.move", { step_key: step.step_key, to_index: idx - 1 })}
													>
														↑
													</button>
													<button
														type="button"
														className="btn btn--sm"
														disabled={busy || idx >= steps.length - 1}
														onClick={() => void runCommand("step.move", { step_key: step.step_key, to_index: idx + 1 })}
													>
														↓
													</button>
												</>
											) : null}
											{permissions.editStep ? (
												<button
													type="button"
													className="btn btn--sm"
													disabled={busy}
													onClick={() => {
														setErrors([]);
														setAddOpen(false);
														setEditingKey(editingKey === step.step_key ? null : step.step_key);
														setStepForm({
															kind: step.kind ?? "task",
															standalone: step.kind === "standalone" ? remoteStandaloneSettings(step) : INHERIT_ALL,
															description: step.description,
															acceptanceCriteria: step.acceptance_criteria ?? "",
															manualReview: step.manual_review,
															// A standalone step has none; on is what any agent step starts with, should it become one.
															useSubagent: step.kind === "standalone" || step.use_subagent,
															maxRetries: String(step.max_retries),
															retryInterval: String(step.retry_interval_seconds),
															recoverOnFailure: step.recover_on_failure === true,
															maxRecoveries: step.max_recoveries ?? DEFAULT_MAX_RECOVERIES,
														});
													}}
												>
													{editingKey === step.step_key ? "Close" : "Edit"}
												</button>
											) : null}
											{permissions.manage ? (
												<button
													type="button"
													className="btn btn--sm"
													disabled={busy}
													onClick={() => void runCommand("step.remove", { step_key: step.step_key })}
												>
													Remove
												</button>
											) : null}
										</div>
									</div>
									<div className="sync-step-plan__meta">
										{step.kind === "standalone" ? <StandaloneBadge /> : null}
										{step.acceptance_criteria?.trim() ? <span className="badge badge--neutral">judged</span> : null}
										{step.manual_review ? <span className="badge badge--neutral">manual review</span> : null}
										{step.use_subagent && step.kind !== "standalone" ? <span className="badge badge--neutral">subagent</span> : null}
										{step.max_retries > 0 ? (
											<span className="badge badge--neutral">{`retries ${step.max_retries}`}</span>
										) : null}
										<RecoveryMarker step={{ recoverOnFailure: step.recover_on_failure === true, maxRecoveries: step.max_recoveries ?? DEFAULT_MAX_RECOVERIES }} />
										{step.recover_on_failure ? (
											<span className="badge badge--neutral" title="Max recoveries">{`max recoveries ${step.max_recoveries ?? DEFAULT_MAX_RECOVERIES}`}</span>
										) : null}
									</div>
									{step.kind === "standalone" ? (
										<StandaloneFacts step={{ kind: "standalone", ...remoteStandaloneSettings(step) }} className="sync-step-plan__standalone" />
									) : null}
									{permissions.editStep && editingKey === step.step_key ? (
										<StepEditorForm
											form={stepForm}
											setForm={setStepForm}
											intervalEnabled={(Number.parseInt(stepForm.maxRetries, 10) || 0) > 1}
											busy={busy}
											onSubmit={(e) => {
												e.preventDefault();
												void onSaveStepEdit(step, stepForm);
											}}
											onCancel={() => {
												setErrors([]);
												setEditingKey(null);
											}}
											submitLabel="Save step"
											error={errorText}
											stored={step}
											standaloneReason={standaloneReason}
											runners={standaloneRunners}
											models={standaloneModels}
										/>
									) : null}
								</li>
							))}
						</ol>
					</section>

					{selected.local_id ? (
						<CollapsibleSection
							id="client-activity"
							title="Client activity"
							summary={reportedDetail ? (reportedDetail.workflow?.status ?? "reporting") : "Loading…"}
							actions={
								reportedDetail ? (
									<button
										type="button"
										className="btn btn--sm btn--ghost"
										onClick={() => onOpenInActivity(selected.local_id!)}
									>
										Open in Activity tab
									</button>
								) : null
							}
						>
							<p className="hint">
								Live run state from the client hub (same feed as Activity when reporting is enabled).
							</p>
							{reportedDetail ? (
								<div className="wf-embed">
									<WorkflowDetail detail={reportedDetail} error={null} onClose={() => {}} embedded />
								</div>
							) : reportedDetailErr ? (
								<div className="empty">
									No ingest data for this workflow yet — ensure the client reports to this server
									(`TARGET_REPORT_URL`).
								</div>
							) : (
								<div className="empty">Loading client activity…</div>
							)}
						</CollapsibleSection>
					) : null}

					{errorText && !addOpen && editingKey === null ? <div className="err">{errorText}</div> : null}

					<CollapsibleSection
						id="recent-events"
						title="Recent events"
						summary={`${events?.length ?? 0} event${events?.length === 1 ? "" : "s"}`}
					>
						{!events || events.length === 0 ? (
							<div className="empty">No sync events for this workflow yet.</div>
						) : (
							<ul className="sync-event-feed">
								{events.map((ev) => (
									<li key={ev.id}>
										<span className="mono">{timeAgo(ev.received_at)}</span>
										<span className="badge badge--neutral">{ev.type}</span>
										<span className="sync-event-payload">{formatSyncEventSummary(ev)}</span>
									</li>
								))}
							</ul>
						)}
					</CollapsibleSection>
				</div>
			) : null}
		</div>
	);
}

function StepEditorForm({
	form,
	setForm,
	intervalEnabled,
	busy,
	onSubmit,
	onCancel,
	submitLabel,
	error,
	stored,
	standaloneReason,
	runners,
	models,
}: {
	form: StepFormState;
	setForm: (next: StepFormState) => void;
	intervalEnabled: boolean;
	busy: boolean;
	onSubmit: (e: FormEvent) => void;
	onCancel: () => void;
	submitLabel: string;
	/** Why the last save was refused; empty when it wasn't. */
	error: string;
	/** The step being edited, or null when adding one. */
	stored: SyncRemoteStepRow | null;
	/** Why this hub can't run standalone steps, or null when it can. */
	standaloneReason: string | null;
	/** The agents the hub has, and the models it is known to run. */
	runners: readonly string[];
	models: readonly string[];
}) {
	const standalone = form.kind === "standalone";
	// Only a step that has not run yet can change kind (the hub's rule).
	const kindLocked = stored !== null && stored.status != null && stored.status !== "pending";
	const kindHint = standaloneReason
		? `Standalone steps can't be used here: ${standaloneReason}`
		: kindLocked
			? "Only a step that has not run yet can change its type."
			: "An agent step is a turn of the workflow's conversation. A standalone step runs outside it, in one of its own.";
	return (
		<form className="sync-step-form" onSubmit={onSubmit}>
			{form.kind === "command" ? null : (
				<Field label="Step type" hint={kindHint}>
					{(props) => (
						<select
							{...props}
							className="select"
							value={form.kind}
							disabled={kindLocked}
							onChange={(e) => setForm({ ...form, kind: e.target.value === "standalone" ? "standalone" : "task" })}
							data-step-kind
						>
							<option value="task">Agent step</option>
							<option value="standalone" disabled={standaloneReason !== null && stored?.kind !== "standalone"}>
								Standalone step{standaloneReason ? " (not supported by this hub)" : ""}
							</option>
						</select>
					)}
				</Field>
			)}
			{standalone ? (
				<StandaloneStepFields
					value={form.standalone}
					onChange={(next) => setForm({ ...form, standalone: next })}
					runners={runners}
					runnerHint={runners.length === 0 ? "This client is not reporting its agents right now, so only the inherited one can be chosen." : undefined}
					models={models}
					modelHint="The hub does not report its list of models: type an id the agent knows. Blank = inherited."
					keptHint="If it lets the step do more than its workflow, the hub refuses any edit made here, even one of the text."
				/>
			) : null}
			<Field
				label="Task description"
				required
				hint="What the agent should do in this step."
			>
				{(props) => (
					<textarea
						{...props}
						className="input"
						required
						rows={3}
						value={form.description}
						onChange={(e) => setForm({ ...form, description: e.target.value })}
						placeholder="What the agent should do in this step…"
					/>
				)}
			</Field>
			<Field
				label="Acceptance criteria"
				hint="If set, the agent self-evaluates its result after running and re-runs the step on a reject, up to the retry budget."
			>
				{(props) => (
					<textarea
						{...props}
						className="input"
						rows={2}
						value={form.acceptanceCriteria}
						onChange={(e) => setForm({ ...form, acceptanceCriteria: e.target.value })}
						placeholder="Optional — what a good result must satisfy."
					/>
				)}
			</Field>
			<Field
				label="Manual review"
				hint="The workflow stops after this step and waits for you. No further step runs until you continue it."
			>
				{(props) => (
					<label className="sync-toggle">
						<input
							{...props}
							type="checkbox"
							checked={form.manualReview}
							onChange={(e) => setForm({ ...form, manualReview: e.target.checked })}
						/>
						Stop after this step for a human continue
					</label>
				)}
			</Field>
			{standalone ? null : (
				<Field
					label="Use subagent"
					hint="On: the agent delegates this step to a subagent, so the shared session only keeps its summary. Off: it solves the step itself."
				>
					{(props) => (
						<label className="sync-toggle">
							<input
								{...props}
								type="checkbox"
								checked={form.useSubagent}
								onChange={(e) => setForm({ ...form, useSubagent: e.target.checked })}
							/>
							Delegate this step to a subagent
						</label>
					)}
				</Field>
			)}
			<div className="sync-step-form__grid">
				<Field label="Max retries" hint="How many times the step may re-run after a rejected result.">
					{(props) => (
						<input
							{...props}
							type="number"
							className="input"
							min={0}
							value={form.maxRetries}
							onChange={(e) => setForm({ ...form, maxRetries: e.target.value })}
						/>
					)}
				</Field>
				<Field
					label="Interval (s)"
					hint="Seconds to wait before each re-run after a judge reject. Only editable with more than one retry."
				>
					{(props) => (
						<input
							{...props}
							type="number"
							className="input"
							min={0}
							disabled={!intervalEnabled}
							value={intervalEnabled ? form.retryInterval : "0"}
							onChange={(e) => setForm({ ...form, retryInterval: e.target.value })}
							title="Seconds to wait before each re-run after a judge reject. Only editable with more than one retry."
						/>
					)}
				</Field>
			</div>
			<RecoveryFields
				recoverOnFailure={form.recoverOnFailure}
				maxRecoveries={form.maxRecoveries}
				onChange={(next) => setForm({ ...form, ...next })}
			/>
			{error ? (
				<p className="msg msg--error" role="alert">
					{error}
				</p>
			) : null}
			<div className="sync-step-form__actions">
				<button type="submit" className="btn btn--sm btn--on" disabled={busy || !form.description.trim()}>
					{submitLabel}
				</button>
				<button type="button" className="btn btn--sm" disabled={busy} onClick={onCancel}>
					Cancel
				</button>
			</div>
		</form>
	);
}
