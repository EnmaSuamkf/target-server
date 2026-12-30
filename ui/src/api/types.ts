/**
 * The shapes `server.mjs` returns, mirrored as types.
 *
 * These are hand-written on purpose: `db.mjs` is plain JS and maps every SQLite
 * row to camelCase itself (see `rowToEvent`, `listInstances`, `stats`,
 * `workflowAggregates`, `workflowDetail`), so this file is the one place that
 * states the contract for the UI. Keep it in sync with those mappers.
 */

/** One activity event as stored and served (§7 of the wire contract). */
export interface EventRow {
	id: string;
	instanceId: string;
	kind: string;
	workflowId: string | null;
	sessionId: string | null;
	version: string | null;
	createdAt: string | null;
	receivedAt: string;
	data: Record<string, unknown>;
}

/** A reporting machine. */
export interface InstanceRow {
	instanceId: string;
	displayName: string | null;
	version: string | null;
	firstSeenAt: string;
	lastSeenAt: string;
	eventsCount: number;
}

/** A reporting user — an instance display name, with its totals. */
export interface UserRow {
	name: string;
	instances: number;
	events: number;
	lastSeenAt: string;
}

export interface CountByKind {
	kind: string;
	count: number;
}

export interface CountByVersion {
	version: string;
	count: number;
}

/** `GET /api/stats` — every number the KPI row and the breakdowns show. */
export interface Stats {
	totalEvents: number;
	totalInstances: number;
	workflows: number;
	failures: number;
	byKind: CountByKind[];
	byVersion: CountByVersion[];
	/** Distinct values ever reported (unfiltered), for the filter dropdowns. */
	agents: string[];
	sandboxes: string[];
	/** `costUsd` is null when no session could be priced (never 0). */
	usage: { inputTokens: number; outputTokens: number; costUsd: number | null; unpricedSessions: number };
}

/**
 * Run state as the server derives it; anything else degrades to a neutral badge.
 * `recovering`: a Failure recovery agent is fixing the plan of a step that failed
 * for good (an active status, see lib/workflowStatus.ts).
 */
export type WorkflowStatus = "running" | "recovering" | "completed" | "failed" | "cancelled" | "draft" | string;
export type StepStatus = "pending" | "running" | "done" | "failed" | string;

/**
 * The quota wait that holds a workflow (contract row S6, from the hub's `workflow.quota_wait`
 * event and its plan). Times are ISO strings; `resetsAt` is per blocking window.
 */
export interface QuotaWait {
	runner: string | null;
	model: string | null;
	stepId: string | null;
	operation: { kind: string | null; phase: string | null; manual: boolean; branch: string | null };
	reason: string | null;
	thresholdPercent: number | null;
	/** The harness the wait comes from (contract row K3), or null when the hub did not send one. */
	harness: "claude" | "codex" | "copilot" | null;
	/** The effective threshold the wait was checked against (contract row K3), or null when the hub did not send it. */
	effectiveThreshold: number | null;
	blockingWindows: { kind: "five_hour" | "weekly" | string | null; scope: string | null; usedPercent: number | null; resetsAt: string | null }[];
	since: string | null;
	nextCheckAt: string | null;
	lastCheckAt: string | null;
	checks: number;
	pausedByOperator: boolean;
}

/** One aggregate row per workflow, folded from its event stream. */
export interface WorkflowRow {
	workflowId: string;
	name: string;
	user: string | null;
	instanceId: string | null;
	agent: string | null;
	sandbox: string | null;
	image: string | null;
	firstSeenAt: string;
	lastActivityAt: string;
	stepsAdded: number;
	stepsStarted: number;
	stepsDone: number;
	stepsFailed: number;
	/** Plan size the progress bar divides by (see `workflowAggregates`). */
	stepsTotal: number;
	tokens: { input: number; output: number };
	/** Estimated spend; null when no session has a price rule. */
	costUsd: number | null;
	/** True when only some sessions were priced, so `costUsd` is a lower bound. */
	costPartial: boolean;
	status: WorkflowStatus;
	/** The quota wait holding the workflow, or null (the `quota_wait` status says the same). */
	quotaWait: QuotaWait | null;
	/**
	 * Whether this row's shape came from a `workflow.plan` snapshot. Without one
	 * the server is folding lifecycle events, which cannot describe steps that
	 * never ran — so the canvas would be drawing a guess, and says so instead.
	 */
	hasPlan?: boolean;
	/**
	 * The model Failure recovery runs with (the hub's `recovery_model`). Null =
	 * the CLI default, which is also what a hub from before the feature reads as.
	 */
	recoveryModel?: string | null;
	/**
	 * The effort Failure recovery runs with (the hub's `recovery_effort`). Null = the
	 * CLI default, which is also what a hub from before efforts reads as.
	 */
	recoveryEffort?: string | null;
	/**
	 * The agent Failure recovery runs with (the hub's `recovery_agent`): an agent id, or null = the workflow's own
	 * agent. Absent when no event of the workflow ever carried the key (a hub from before it): the detail shows nothing.
	 */
	recoveryAgent?: string | null;
	/** The Target and milestone the workflow is in, as its hub reported; null = none. Optional: an older server sends none. */
	targetId?: string | null;
	milestoneId?: string | null;
	/** How to name them; null when this server has no snapshot of the Target. */
	target?: { name: string; position: number | null; title: string | null } | null;
}

/** `paused` is derived: an active Target whose planner is paused. Anything else degrades to a neutral badge. */
export type TargetDisplayStatus = "draft" | "active" | "paused" | "achieved" | "abandoned" | string;
export type TargetMilestoneStatus = "planned" | "ready" | "running" | "waiting" | "failed" | "done" | "skipped" | string;

export interface TargetMilestoneState {
	position: number;
	title: string;
	status: TargetMilestoneStatus;
}

/** One Target of `GET /api/targets` (docs/targets.md). Tokens and cost: its workflows plus its planner. */
export interface TargetRow {
	targetId: string;
	name: string;
	instanceId: string;
	user: string | null;
	status: string;
	displayStatus: TargetDisplayStatus;
	plannerPaused: boolean;
	milestoneCount: number;
	milestonesDone: number;
	milestones: TargetMilestoneState[];
	/** The first milestone that is neither done nor skipped. */
	current: { position: number; title: string } | null;
	/** The milestones' workflows, without the planner. */
	workflowCount: number;
	tokensIn: number;
	tokensOut: number;
	/** Null when none of its workflows could be priced (never 0). */
	estCost: number | null;
	lastActivity: string;
}

export interface TargetsResponse {
	targets: TargetRow[];
}

export interface TargetRelease {
	version: string | null;
	tag: string | null;
	createdAt: string | null;
}

export interface TargetWorkflow {
	workflowId: string;
	name: string;
	/** Null: linked on the hub, but it has reported nothing to this server. */
	status: WorkflowStatus | null;
	steps: { done: number; total: number };
	/** The wait holding the workflow (contract row S6), or null. */
	quotaWait: QuotaWait | null;
	tokensIn: number;
	tokensOut: number;
	estCost: number | null;
}

export interface TargetMilestone extends TargetMilestoneState {
	milestoneId: string | null;
	createdBy: string | null;
	release: TargetRelease | null;
	workflows: TargetWorkflow[];
}

/** One planner log entry: wake, decision, release, fail or operator. */
export interface TargetLogEntry {
	kind: string | null;
	milestoneId: string | null;
	message: string;
	createdAt: string | null;
}

export interface TargetDetailRow extends Omit<TargetRow, "milestones"> {
	goal: string;
	doneCriteria: string;
	plannerWorkflowId: string | null;
	releaseTagPattern: string;
	planner: { workflowId: string; name: string; agent: string | null; status: WorkflowStatus | null; quotaWait: QuotaWait | null; estCost: number | null } | null;
	milestones: TargetMilestone[];
	/** Newest first. */
	log: TargetLogEntry[];
}

/** `GET /api/targets/:targetId`. */
export interface TargetDetailResponse {
	target: TargetDetailRow;
}

/**
 * One step, from the `workflow.plan` snapshot where there is one, falling back
 * to a fold of `step.added` + the lifecycle events.
 *
 * The fields below `hasAcceptanceCriteria` are what the canvas lays out from —
 * they are only fully populated from a snapshot. `WorkflowStep` structurally
 * satisfies `CanvasStep` (see lib/canvasLayout.ts), which is what lets the
 * server reuse the hub's geometry verbatim instead of approximating it.
 */
/**
 * What a standalone step may set for itself (kind "standalone": it runs outside
 * the workflow's conversation, in a session of its own). Null = inherited from
 * the workflow. Plain strings on purpose: a newer hub may send a value this
 * dashboard does not know, and it has to show it and keep it.
 */
export interface StandaloneSettings {
	standaloneRunner: string | null;
	standaloneModel: string | null;
	/** How much the step reasons (efforts.mjs). Null = the step's own default. */
	standaloneEffort: string | null;
	standalonePermissionMode: string | null;
	standaloneSandbox: string | null;
}

/** The same settings on the wire: remote steps and the commands that write them. */
export interface StandaloneWireSettings {
	standalone_runner: string | null;
	standalone_model: string | null;
	standalone_effort: string | null;
	standalone_permission_mode: string | null;
	standalone_sandbox: string | null;
}

/** The four settings come only with a standalone step. */
export interface WorkflowStep extends Partial<StandaloneSettings> {
	stepId: string;
	orderIndex: number | null;
	description: string | null;
	status: StepStatus;
	statusAt: string | null;
	durationMs: number | null;
	retryCount: number | null;
	startedAt: string | null;
	finishedAt: string | null;
	judged: "pass" | "fail" | null;
	manualReview: boolean;
	hasAcceptanceCriteria: boolean;
	/** "context" for the hub-owned context step, "command" for a pipeline step, "standalone" for one outside the conversation, "task" for everything else. */
	kind?: "context" | "task" | "command" | "standalone";
	/** The pipeline a command step runs. */
	pipelineId?: string | null;
	pipelineInputs?: Record<string, string>;
	/** The pipeline's name, or null when neither the server's catalog nor the hub gives one. Never the id. */
	pipeline?: { id: string; name: string | null } | null;
	/** Which job a `running` step is on — "judge" is what turns the circle on; `on_success` / `on_failure` a command step's branch agent. */
	phase?: "exec" | "judge" | "on_success" | "on_failure";
	acceptanceCriteria?: string | null;
	useSubagent?: boolean;
	manualRun?: boolean;
	maxRetries?: number | null;
	/** When a failed step's next attempt is due (ISO-8601). Optional: an older hub does not send it. Read only for a `pending` step. */
	retryAt?: string | null;
	selected?: boolean;
	/** A command step's branch agents, from the hub's plan. Null = none. */
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
	/** The branch agent itself failed (not the pipeline). */
	branchFailed?: boolean;
	/**
	 * Failure recovery (plan `recover_on_failure` / `max_recoveries` /
	 * `recovery_count`): the per-step toggle, its budget and how much is used.
	 * Optional: an older server omits them; read as false / 1 / 0.
	 */
	recoverOnFailure?: boolean;
	maxRecoveries?: number;
	recoveryCount?: number;
	/** Sticky notes reconstructed from step.note.* events. */
	notes?: StepNote[];
}

/** What a `step.recovery` event says happened (the hub's docs/failure-recovery.md). */
export type StepRecoveryAction = "started" | "relaunched" | "gave_up";

/**
 * The `data` of a `step.recovery` event, as the hub sends it. `reason` is why
 * the step failed (started / relaunched) or why the recovery gave up; `changes`
 * is the plan changes joined with "; " (empty at `started`). The rest is
 * optional context.
 */
export interface StepRecoveryEventData {
	step_id?: string;
	order_index?: number;
	action: StepRecoveryAction;
	reason: string;
	changes: string;
	recovery_id?: string;
	failure_kind?: "judge_rejected" | "command_failed" | "timeout" | string;
	recovery_count?: number;
	max_recoveries?: number;
	/** The recovery agent's own explanation, on `relaunched`. */
	summary?: string;
}

export type StepNoteTheme = "warning" | "success" | "neutral";

export interface StepNote {
	id: string;
	theme: StepNoteTheme;
	content: string;
	/** Who wrote the note: "agent" or "operator" (a missing value means operator). */
	source?: StepNoteSource | null;
	createdAt?: string | null;
	updatedAt?: string | null;
}

export type StepNoteSource = "operator" | "agent";

/**
 * One session's `usage.snapshot`, normalised by the server
 * (`normalizeUsageSnapshot` in db.mjs). `inputTokens` is the FULL input —
 * uncached + cache creation + cache read — which is the number the operator's
 * client prints as "in"; the bare uncached field is kept as
 * `inputTokensUncached` for anyone who wants the breakdown.
 *
 * The context/model fields are only populated by hubs new enough to send them;
 * older snapshots report zeros there and the meter says so.
 */
export interface UsageSession {
	sessionId: string | null;
	receivedAt: string;
	inputTokens: number;
	outputTokens: number;
	inputTokensUncached: number;
	cacheCreation: number;
	cacheRead: number;
	contextTokens: number;
	contextWindow: number;
	contextPct: number;
	contextEstimated?: boolean;
	reasoningTokens?: number;
	model: string | null;
	/** The agent that ran this session (contract S3), or null when none is known. */
	agent?: string | null;
	turns: number;
	includesSubagents: boolean;
	compacted: boolean;
	/** Priced figure: the hub's own cost, a pricing rule, or null when neither applies. */
	costUsd: number | null;
	costSource?: "hub" | "pricing" | "unpriced";
}

/** The usage of a standalone step's own session, never the workflow's conversation. */
export interface StandaloneUsageSession extends UsageSession {
	standalone: true;
	/** The step it belongs to, or null when the hub did not say. */
	stepId: string | null;
}

/** A workflow's spend: the latest snapshot per session, plus their totals (which include the standalone sessions). */
export interface WorkflowUsage {
	inputTokens: number;
	outputTokens: number;
	costUsd?: number | null;
	unpricedSessions?: number;
	/** The workflow's own conversation: what the context meter reads. */
	sessions: UsageSession[];
	/** The sessions of the standalone steps, apart. Optional: an older server has none. */
	standaloneSessions?: StandaloneUsageSession[];
}

/** `GET /api/workflows/:id`. */
export interface WorkflowDetailResponse {
	workflow: WorkflowRow;
	steps: WorkflowStep[];
	/** Optional only for servers older than the usage readout. */
	usage?: WorkflowUsage;
	events: EventRow[];
}

export interface InstancesResponse {
	instances: InstanceRow[];
}
export interface UsersResponse {
	users: UserRow[];
}
export interface EventsResponse {
	events: EventRow[];
}
/**
 * `GET /api/workflows?limit=&offset=` — ONE PAGE of the list plus the unpaged
 * match count the pager reads "of N" from.
 */
export interface WorkflowsResponse {
	workflows: WorkflowRow[];
	total: number;
	limit: number;
	offset: number;
}

/** `GET /api/workflows/names` — every match, id+name only, for the dropdown. */
export interface WorkflowNamesResponse {
	workflows: Pick<WorkflowRow, "workflowId" | "name">[];
}

/** The dashboard filter state, mapped 1:1 onto the API's query params. */
export type RangeId = "all" | "1h" | "24h" | "7d" | "30d" | "custom";

export interface Filters {
	range: RangeId;
	/** `datetime-local` values (local time), only used when `range === "custom"`. */
	from: string;
	to: string;
	user: string;
	instance: string;
	workflow: string;
	kind: string;
	agent: string;
	sandbox: string;
}

export const EMPTY_FILTERS: Filters = {
	range: "all",
	from: "",
	to: "",
	user: "",
	instance: "",
	workflow: "",
	kind: "",
	agent: "",
	sandbox: "",
};

/** Human account (dashboard operator), from /api/auth/*. */
export interface AuthUser {
	id: string;
	email: string;
	role?: string;
	permissions: string[];
	createdAt?: string;
	lastLoginAt?: string | null;
	status?: "pending" | "active";
	usesDefaultPassword?: boolean;
	inviteAllowPassword?: boolean;
	inviteAllowGoogle?: boolean;
	superuser?: boolean;
	org?: { id: string; slug: string; name: string } | null;
	organizations?: { id: string; slug: string; name: string }[];
}

export type PermissionScope = "server" | "client";

export interface PermissionCatalogEntry {
	id: string;
	label: string;
	description: string;
}

export interface PermissionCatalogGroup {
	id: string;
	scope: PermissionScope;
	label: string;
	description: string;
	permissions: PermissionCatalogEntry[];
}

/** Closed RBAC vocabulary from GET /api/auth/me — presentation only, not authorization. */
export interface PermissionCatalog {
	groups: PermissionCatalogGroup[];
}

export interface AuthSession {
	user: AuthUser;
	catalog: PermissionCatalog;
}

export interface AuthRole {
	id: string;
	name: string;
	isSystem: boolean;
	permissions: string[];
	userCount: number;
	createdAt: string;
	updatedAt: string;
}

export type InviteActivation = {
	password: boolean;
	google: boolean;
};

export type InviteLinks = {
	url?: string;
	setupUrl?: string;
	loginUrl?: string;
	expiresAt?: string;
};

export interface FieldError {
	field: string;
	code: string;
	message: string;
}

/** Superuser control-plane organization (`GET /api/platform/orgs`). */
export type PlatformOrgStatus = "active" | "disabled";

export interface PlatformOrg {
	id: string;
	slug: string;
	name: string;
	status: PlatformOrgStatus;
	createdAt: string;
	userCount: number;
	deviceCount: number;
	adminEmail?: string | null;
	adminStatus?: "pending" | "active" | null;
}

/** `DELETE /api/platform/orgs/:id` result: counts taken before delete, plus where the DB files went. */
export interface DeletedPlatformOrg {
	id: string;
	slug: string;
	name: string;
	userCount: number;
	deviceCount: number;
	archivedTo: string[];
}

/** Sync client registered for remote control (`GET /api/sync/clients`). */
export interface SyncClientRow {
	id: string;
	name: string | null;
	status: string;
	availability: "idle" | "busy" | null;
	capabilities: {
		commands: string[];
		version: string | null;
		instance_id: string | null;
		runners?: { id: string; installed: boolean }[];
		resources?: {
			version: number;
			templates: boolean;
			tcp_tools: boolean;
			resource_sets: boolean;
		} | null;
		/** The step kinds the hub runs; empty or absent for a hub from before standalone steps. */
		step_kinds?: string[];
	} | null;
	last_seen_at: string | null;
	created_at: string;
}

export interface SyncClientsResponse {
	clients: SyncClientRow[];
}

/** Safe dashboard projection of a linked hub; credentials and keys never appear here. */
export interface LinkedDevice {
	id: string;
	ownerUserId: string;
	name: string;
	hubVersion: string | null;
	scopes: string[];
	status: "active" | "rotating" | "revoked";
	/** Reachability derived server-side from last use and the configured TTL. */
	operationalStatus: "online" | "offline" | "revoked";
	credentialVersion: number;
	createdAt: string;
	updatedAt: string;
	lastUsedAt: string | null;
	revokedAt: string | null;
	revocationReason: string | null;
}

export interface LinkedDevicesResponse {
	devices: LinkedDevice[];
}

/** Server-managed workflow on a client machine. */
export interface SyncRemoteWorkflowRow {
	id: string;
	client_id: string;
	name: string | null;
	status: string | null;
	local_id: string | null;
	sandbox: string | null;
	agent: string | null;
	/** The recovery model sent on `workflow.create`; null = none (the CLI default). */
	recovery_model?: string | null;
	/** The recovery effort sent on `workflow.create`; null = none (the CLI default). Absent from an older server. */
	recovery_effort?: string | null;
	conversation_context: string | null;
	step_count: number;
	steps_pending_sync: number;
	tcp_selections?: TcpSelection[];
	resource_selections?: ResourceSelection[];
	/** Scheduled series this workflow is an instance of (null when not scheduled). */
	series_id?: string | null;
	scheduled_for?: string | null;
	schedule_state?: string | null;
	next_run_at?: string | null;
	archived_at?: string | null;
	created_by?: "server" | "hub";
	/** The hub's quota wait for this workflow, camelCase in this view, or null. */
	quotaWait?: QuotaWait | null;
	created_at: string;
}

/** Recurrence of a scheduled series; `at`/`time` are local wall-clock in the series timezone. */
export type ScheduleSpec =
	| { kind: "once"; at: string }
	| { kind: "daily"; time: string }
	| { kind: "weekly"; days: number[]; time: string };

/** Body of create-with-schedule and PUT /api/sync/remote-workflows/:id/schedule. */
export interface ScheduleBody {
	spec: ScheduleSpec;
	timezone: string;
	include_previous: boolean;
}

export interface SyncScheduleSeries {
	id: string;
	client_id: string;
	name: string;
	spec: ScheduleSpec;
	timezone: string;
	include_previous: boolean;
	state: "active" | "cancelled" | "broken";
	created_by: string;
	created_at: string;
	updated_at: string;
}

export interface SyncScheduleNotice {
	id: string;
	series_id: string;
	remote_id: string | null;
	kind: string;
	reason: string | null;
	occurrences: string[] | null;
	created_at: string;
}

export interface SyncScheduleSeriesRow extends SyncScheduleSeries {
	instances: SyncRemoteWorkflowRow[];
	notices: SyncScheduleNotice[];
}

export interface SyncScheduleSeriesResponse {
	series: SyncScheduleSeriesRow[];
}

/** Planned step mirrored on the server (operator view). */
export interface SyncRemoteStepRow extends Partial<StandaloneWireSettings> {
	step_key: string;
	/** Absent from an older server. The four standalone settings come only with "standalone". */
	kind?: "task" | "command" | "standalone";
	order_index: number;
	description: string;
	acceptance_criteria: string | null;
	manual_review: boolean;
	use_subagent: boolean;
	max_retries: number;
	retry_interval_seconds: number;
	/** Failure recovery: the toggle and its budget (false / 1 from an older server). */
	recover_on_failure?: boolean;
	max_recoveries?: number;
	status: string;
	on_client: boolean;
	run_selected: boolean;
}

export interface SyncCommand {
	id: string;
	type: string;
	remote_id: string | null;
	sequence: number;
	payload: Record<string, unknown>;
	status: string;
	created_at: string;
	/** The hub's outcome once it acked, or null. A quota recheck: `{ resumed, quota_wait }` (QuotaRecheckResult). */
	result?: Record<string, unknown> | null;
	/** The hub's error once it failed the command, or null (`no_quota_wait`, or another message). */
	error?: { code?: string; message?: string } | null;
}

/** The ack result of `workflow.quota_recheck` (contract row S3). `quota_wait` is the hub's wire shape, snake_case, or null. */
export interface QuotaRecheckResult {
	resumed: boolean;
	quota_wait: Record<string, unknown> | null;
}

export interface SyncRemoteWorkflowDetailResponse {
	remote_workflow: SyncRemoteWorkflowRow;
	steps: SyncRemoteStepRow[];
	pending_commands: SyncCommand[];
	/** The newest commands of this workflow, any status, with their outcomes (absent from an older server). */
	recent_commands?: SyncCommand[];
}

export interface SyncRemoteWorkflowsResponse {
	remote_workflows: SyncRemoteWorkflowRow[];
}

export interface SyncCreateRemoteWorkflowResponse {
	remote_workflow: SyncRemoteWorkflowRow;
	command: SyncCommand;
	series?: SyncScheduleSeries | null;
	schedule_command?: SyncCommand | null;
}

export interface SyncEventRow {
	id: string;
	client_id: string;
	remote_id: string | null;
	type: string;
	payload: Record<string, unknown>;
	received_at: string;
}

export interface SyncEventsResponse {
	events: SyncEventRow[];
}

export type RemoteResourceDomain = "templates" | "tcp-tools" | "resource-sets";

export interface RemoteResource {
	clientId: string;
	domain: "templates" | "tcp_tools" | "resource_sets";
	id: string;
	name: string;
	data: Record<string, unknown>;
	revision: number;
	updatedAt: string;
}

export interface RemoteResourcesResponse {
	contract_version: "sync/v2";
	resources: RemoteResource[];
}

export interface RemoteResourceActions {
	create: boolean;
	edit: boolean;
	delete: boolean;
	import: boolean;
	export: boolean;
}

export interface RemoteResourceBundle {
	contract_version?: "sync/v2";
	domain?: "templates" | "tcp_tools" | "resource_sets";
	resources: Array<{ id: string; name: string; data?: Record<string, unknown> }>;
}

/** Server-owned catalog (Agent Resources tab) — same shapes as the hub, stored on this server. */
export interface TemplateStepNote {
	id: string;
	content: string;
	theme: StepNoteTheme;
}

/** The four standalone settings come only with a standalone step. */
export interface TemplateStep extends Partial<StandaloneSettings> {
	/** "command" runs a pipeline, "standalone" runs outside the conversation; anything else (or absent) is an agent step. */
	kind?: "task" | "command" | "standalone";
	description: string;
	acceptanceCriteria: string | null;
	manualReview: boolean;
	useSubagent: boolean;
	maxRetries: number;
	retryIntervalSeconds: number;
	/** Failure recovery: the toggle and its budget. Absent in an older template = false / 1. */
	recoverOnFailure?: boolean;
	maxRecoveries?: number;
	notes?: TemplateStepNote[];
	pipelineId?: string | null;
	pipelineInputs?: Record<string, string>;
	/** The pipeline's name, or null when neither the server's catalog nor the hub gives one. Never the id. */
	pipeline?: { id: string; name: string | null } | null;
	/** A command step's branch-agent tasks: no criteria, no judge. Absent = no agent. */
	onSuccessTask?: string | null;
	onFailureTask?: string | null;
}

/** One YAML job definition stored on this server. `source` is the YAML text. */
export interface Pipeline {
	id: string;
	name: string;
	tags: string[];
	source: string;
	sourceHash: string;
	syncRoleIds?: string[];
	createdAt: string;
	updatedAt: string;
}

export interface PipelineInput {
	source: string;
	tags: string[];
	syncRoleIds?: string[];
}

export interface PipelineError {
	line: number | null;
	path: string;
	message: string;
}

/** The answer of POST /api/pipelines/validate. `inputs` are the declared ones, for a command step's fields. */
export interface PipelineValidation {
	ok: boolean;
	name?: string;
	inputs?: Array<{ name: string; required: boolean; default: string | null }>;
	errors: PipelineError[];
}

export interface PipelinesResponse {
	pipelines: Pipeline[];
}

/** Whether a pipeline import created a row, or found the same text already here and reused it. */
export type PipelineImportAction = "created" | "reused";

/** `POST /api/pipelines/import`: `pipelines` lists every entry, and `results` says, in the same order, which were created. */
export interface PipelineImportResponse {
	pipelines: Pipeline[];
	results: Array<{ action: PipelineImportAction; pipeline: Pipeline }>;
}

export interface PipelineResponse {
	pipeline: Pipeline;
}

export interface TcpSelection {
	tcpId: string;
	toolNames?: string[] | null;
}

export interface ResourceSelection {
	resourceSetId: string;
	resourceNames?: string[] | null;
}

export interface Template {
	id: string;
	name: string;
	tags: string[];
	steps: TemplateStep[];
	tcpIds: string[];
	tcpSelections: TcpSelection[];
	resourceSelections: ResourceSelection[];
	syncRoleIds?: string[];
	createdAt: string;
	updatedAt: string;
}

export interface TemplateInput {
	name: string;
	tags: string[];
	steps: TemplateStep[];
	tcpIds?: string[];
	tcpSelections?: TcpSelection[];
	resourceSelections?: ResourceSelection[];
	syncRoleIds?: string[];
}

export interface TemplatesResponse {
	templates: Template[];
}

/** One embedded pipeline of a template import. `ref` is the name the bundle's steps used for it. */
export interface TemplateImportPipeline {
	ref: string;
	action: PipelineImportAction;
	pipeline: Pipeline;
}

/**
 * Something a template import did not do exactly as written, though it did not refuse:
 * a pipeline with the same name but other text, or a command step with no pipeline.
 */
export type TemplateImportWarning =
	| { code: "pipeline_name_conflict"; ref: string; name: string }
	| { code: "unresolved_pipeline"; template: string; stepIndex: number; reason: "missing_ref" | "unknown_id" };

/** `POST /api/templates/import` (201): the templates made, the pipelines created or reused, and the warnings. */
export interface TemplateImportResponse {
	templates: Template[];
	pipelines: TemplateImportPipeline[];
	warnings: TemplateImportWarning[];
}

export interface TemplateResponse {
	template: Template;
}

export interface TcpToolInput {
	name: string;
	placeholder: string;
	description: string;
	required?: boolean;
}

export interface TcpTool {
	name: string;
	description: string;
	requestTemplate: string;
	inputs: TcpToolInput[];
	tokens: Record<string, string>;
}

export interface Tcp {
	id: string;
	name: string;
	tags: string[];
	tools: TcpTool[];
	syncRoleIds?: string[];
	createdAt: string;
	updatedAt: string;
}

export interface TcpInput {
	name: string;
	tags: string[];
	tools: TcpTool[];
	syncRoleIds?: string[];
}

export interface TcpsResponse {
	tcps: Tcp[];
}

export interface TcpResponse {
	tcp: Tcp;
}

export type ResourceKind = "skill" | "agent" | "doc";

export interface ResourceFile {
	path: string;
	content: string;
}

export interface Resource {
	name: string;
	description: string;
	kind: ResourceKind;
	entryFile: string;
	content: string;
	files: ResourceFile[];
}

export interface ResourceSet {
	id: string;
	name: string;
	tags: string[];
	resources: Resource[];
	syncRoleIds?: string[];
	createdAt: string;
	updatedAt: string;
}

export interface ResourceSetInput {
	name: string;
	tags: string[];
	resources: Resource[];
	syncRoleIds?: string[];
}

export interface ResourceSetsResponse {
	resourceSets: ResourceSet[];
}

export interface ResourceSetResponse {
	resourceSet: ResourceSet;
}

export interface CatalogActions {
	read: boolean;
	create: boolean;
	edit: boolean;
	delete: boolean;
	import: boolean;
	export: boolean;
}

/** One row from GET /api/catalog/sync-roles. */
export interface CatalogSyncRole {
	id: string;
	name: string;
}

export interface CatalogSyncRolesResponse {
	roles: CatalogSyncRole[];
}

/** One row of the per-organization price table (USD per million tokens). */
export interface PricingRule {
	id: number;
	/** The runner (claude, free-code, cursor); `*` = any. */
	agent: string;
	/** Model name; `*` = any, a trailing `*` is a prefix glob. */
	model: string;
	inputPerMtok: number;
	outputPerMtok: number;
	/** Null falls back to the input rate. */
	cacheReadPerMtok: number | null;
	cacheWritePerMtok: number | null;
	/** '' = always, else the ISO instant the rule starts applying. */
	effectiveFrom: string;
	createdAt: string;
	updatedAt: string;
}

export type PricingRuleInput = Omit<PricingRule, "id" | "createdAt" | "updatedAt">;

/** An (agent, model) pair that reported usage and matches no rule. */
export interface UnpricedUsage {
	agent: string | null;
	model: string | null;
	sessions: number;
	inputTokens: number;
	outputTokens: number;
}

/** `GET /api/settings/pricing`. */
export interface PricingResponse {
	rules: PricingRule[];
	unpriced: UnpricedUsage[];
}

/** What a run is being estimated for; the server needs a template or an agent. */
export interface EstimateQuery {
	templateId?: string;
	agent?: string;
	model?: string;
	steps?: number;
}

/** `GET /api/pricing/estimate`: a range, or too little history to give one. */
export type EstimateResponse =
	| {
			p50: number;
			p90: number;
			sampleSize: number;
			basis: "template" | "agent_model" | "agent";
			perStep: { p50: number; p90: number } | null;
			scaledBy: number | null;
	  }
	| { status: "insufficient_data"; sampleSize: number };

/** The two OTLP signals an organization can export. */
export type OtelSignal = "traces" | "metrics";
export type OtelMetricsTemporality = "cumulative" | "delta";

/** A stored header: the name plus `••••` and the last 4 characters; the value never leaves the server. */
export interface OtelMaskedHeader {
	name: string;
	masked: string;
}

/** `config` of `GET /api/settings/otel`. */
export interface OtelConfig {
	enabled: boolean;
	endpoint: string;
	headers: OtelMaskedHeader[];
	signals: OtelSignal[];
	sendContent: boolean;
	metricsTemporality: OtelMetricsTemporality;
	langfuseAttrs: boolean;
	updatedAt: string | null;
}

/** `status` of `GET /api/settings/otel`; `lastOkAt` / `lastError` come from the export worker. */
export interface OtelStatus {
	enabled: boolean;
	enabledAt: string | null;
	lastOkAt: string | null;
	lastError: string | null;
	outbox: { pending: number; sent: number; dead: number };
}

/** `GET /api/settings/otel`, and the reply to `PUT`. */
export interface OtelSettings {
	/** The current organization; `name` is the id when the organization has no name. Absent on an old server. */
	organization?: { id: string; name: string };
	config: OtelConfig;
	secretsAvailable: boolean;
	allowPrivateEndpoints: boolean;
	status: OtelStatus;
}

/**
 * Body of `PUT /api/settings/otel`; every field is optional and an omitted one keeps its stored value.
 * `headers` is the full set (name -> value): `""` or `null` keeps the stored secret, an unlisted name is removed.
 */
export interface OtelSettingsInput {
	enabled?: boolean;
	endpoint?: string;
	headers?: Record<string, string | null>;
	signals?: OtelSignal[];
	sendContent?: boolean;
	metricsTemporality?: OtelMetricsTemporality;
	langfuseAttrs?: boolean;
}

/** `POST /api/settings/otel/test`: a failed delivery is still HTTP 200 with `ok: false`. */
export interface OtelTestResult {
	ok: boolean;
	status: number | null;
	error: string | null;
}
