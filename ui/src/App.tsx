import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { kindLabel, kindTip } from "./api/kinds.ts";
import type {
	AuthUser,
	PermissionCatalog,
	EventsResponse,
	Filters,
	InstancesResponse,
	Stats,
	TargetDetailResponse,
	TargetsResponse,
	UsersResponse,
	WorkflowDetailResponse,
	WorkflowNamesResponse,
	WorkflowRow,
	WorkflowsResponse,
	SyncClientsResponse,
	SyncEventsResponse,
	SyncRemoteWorkflowDetailResponse,
	SyncRemoteWorkflowsResponse,
	SyncScheduleSeriesResponse,
	LinkedDevicesResponse,
} from "./api/types.ts";
import { EMPTY_FILTERS } from "./api/types.ts";
import { Bars } from "./components/Bars.tsx";
import { ActivityScopeBadge } from "./components/Badges.tsx";
import { EventFeed } from "./components/EventFeed.tsx";
import { FilterBar, RANGE_MS } from "./components/FilterBar.tsx";
import { InstancesTable } from "./components/InstancesTable.tsx";
import { Kpi } from "./components/Kpi.tsx";
import { OtelPanel } from "./components/OtelPanel.tsx";
import { PricingPanel } from "./components/PricingPanel.tsx";
import { Pagination } from "./components/Pagination.tsx";
import { ChangePasswordButton, Topbar } from "./components/Topbar.tsx";
import { RemoteWorkflowsPanel } from "./components/RemoteWorkflowsPanel.tsx";
import { SyncClientsPanel } from "./components/SyncClientsPanel.tsx";
import { DevicesPanel } from "./components/DevicesPanel.tsx";
import { TargetDetail } from "./components/TargetDetail.tsx";
import { TargetsTable } from "./components/TargetsTable.tsx";
import { UsersPanel } from "./components/UsersPanel.tsx";
import { LibraryPanel } from "./components/LibraryPanel.tsx";
import { OrganizationsPanel } from "./components/OrganizationsPanel.tsx";
import { WorkflowDetail } from "./components/WorkflowDetail.tsx";
import { WorkflowsTable } from "./components/WorkflowsTable.tsx";
import { useApi } from "./hooks/useApi.ts";
import { useMediaQuery } from "./hooks/useMediaQuery.ts";
import { PHONE_QUERY } from "./lib/breakpoints.ts";
import { hasPermission } from "./api/permissions.ts";
import { compactNumber, formatUsd, localToIso } from "./lib/format.ts";

const POLL_MS = 4000;
/**
 * Targets change on the scale of milestones, not steps, and each list read sums every
 * Target's workflows: the tab polls four times less often than Activity, which keeps
 * the small production server's reader free.
 */
const TARGETS_POLL_MS = POLL_MS * 4;
const DEFAULT_PAGE_SIZE = 25;

type DashboardTab = "activity" | "targets" | "users" | "remote" | "library" | "settings";

/**
 * The dashboard shell.
 *
 * The filter bar (date range, user, instance, agent, sandbox, workflow, kind)
 * maps 1:1 onto the query params of /api/stats, /api/events and /api/workflows
 * — filtering happens in SQL, so the KPIs, breakdowns, tables and feed below
 * always answer the same question.
 */
export function App({ user, catalog = null, onSignOut }: { user: AuthUser; catalog?: PermissionCatalog | null; onSignOut: () => void }) {
	if (user.superuser) {
		return (
			<>
				<Topbar user={user} subtitle="· Organizations" status="superuser" showOrg={false} onSignOut={onSignOut} />
				<main className="shell">
					<nav className="dash-tabs" aria-label="Dashboard sections">
						<button type="button" className="dash-tab dash-tab--active">
							Organizations
						</button>
					</nav>
					<h1 className="page-title">Organizations</h1>
					<p className="page-sub">Create isolated organizations and invite each one’s first Organization Admin.</p>
					<OrganizationsPanel />
				</main>
			</>
		);
	}

	const can = (permission: string) => hasPermission(user, permission);
	const canActivity = can("activity.read") || can("activity.read.own");
	const ownActivityOnly = can("activity.read.own") && !can("activity.read");
	const canUsers = can("users.manage");
	const canRemote = can("client.read");
	const canCreateRemote = can("client.workflows.create");
	const canAddRemoteStep = can("client.workflows.steps.add");
	const canEditRemoteStep = can("client.workflows.steps.edit");
	const canManageRemote = can("client.workflows.manage");
	const canExecuteRemote = can("client.workflows.execute");

	const canManageDevices = can("devices.manage");
	const canSeeRemoteArea = canRemote || canManageDevices;
	const canPricing = can("pricing.read");
	const canTelemetry = can("telemetry.read");
	const canSettings = canPricing || canTelemetry;
	const canLibrary = can("templates.read") || can("tcp-tools.read") || can("rci.read");
	const availableTabs = useMemo<DashboardTab[]>(
		() => [
			// Targets has no permission of its own: whoever sees Activity sees it, in the same scope.
			...(canActivity ? ["activity" as const, "targets" as const] : []),
			...(canLibrary ? ["library" as const] : []),
			...(canUsers ? ["users" as const] : []),
			...(canSeeRemoteArea ? ["remote" as const] : []),
			...(canSettings ? ["settings" as const] : []),
		],
		[canActivity, canLibrary, canUsers, canSeeRemoteArea, canSettings],
	);
	const [tab, setTab] = useState<DashboardTab>(() => availableTabs[0] ?? "activity");
	useEffect(() => {
		if (!availableTabs.includes(tab)) setTab(availableTabs[0] ?? "activity");
	}, [availableTabs, tab]);
	const [filters, setFilters] = useState<Filters>({ ...EMPTY_FILTERS });
	// Workflow list paging. The list is unbounded — a busy fleet reports
	// thousands — so the dashboard asks for one page and the server never returns
	// more than that.
	const [page, setPage] = useState(0);
	const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);

	// The resolved query string every panel shares. Preset ranges re-anchor at
	// query-build time via Date.now(); the poll keeps them sliding forward.
	const query = useMemo(() => {
		const p = new URLSearchParams();
		const presetMs = RANGE_MS[filters.range];
		if (filters.range !== "all" && filters.range !== "custom" && presetMs) {
			p.set("from", new Date(Date.now() - presetMs).toISOString());
		}
		if (filters.range === "custom") {
			const from = localToIso(filters.from);
			const to = localToIso(filters.to);
			if (from) p.set("from", from);
			if (to) p.set("to", to);
		}
		if (filters.user) p.set("user", filters.user);
		if (filters.instance) p.set("instance", filters.instance);
		if (filters.workflow) p.set("workflow", filters.workflow);
		if (filters.kind) p.set("kind", filters.kind);
		if (filters.agent) p.set("agent", filters.agent);
		if (filters.sandbox) p.set("sandbox", filters.sandbox);
		const s = p.toString();
		return s ? `?${s}` : "";
	}, [filters]);

	// The same query minus the two params /api/workflows ignores. Keeping them
	// out matters now that the list is paged: selecting a workflow must not look
	// like a filter change and bounce the reader back to page 1.
	const listQuery = useMemo(() => {
		const p = new URLSearchParams(query);
		p.delete("workflow");
		p.delete("kind");
		const s = p.toString();
		return s ? `?${s}` : "";
	}, [query]);

	// A narrower list makes the current page meaningless — start over at the top.
	useEffect(() => {
		setPage(0);
	}, [listQuery]);

	const activityActive = tab === "activity" && canActivity;
	const { data: stats, error: statsErr } = useApi<Stats>(activityActive ? `/api/stats${query}` : null, POLL_MS);
	const { data: inst } = useApi<InstancesResponse>(activityActive ? "/api/instances" : null, POLL_MS);
	const { data: users } = useApi<UsersResponse>(activityActive ? "/api/users" : null, POLL_MS);
	// The unfiltered kind list keeps the dropdown stable while a kind filter is applied.
	const { data: allStats } = useApi<Stats>(activityActive ? "/api/stats" : null, POLL_MS * 4);
	const { data: evs } = useApi<EventsResponse>(activityActive ? `/api/events?limit=80${query ? query.replace("?", "&") : ""}` : null, POLL_MS);
	// The workflow-centric views. /api/workflows ignores the workflow/kind
	// filters server-side, so the list stays stable while a workflow is
	// selected; the detail below is what narrows.
	const wfQuery = `${listQuery ? `${listQuery}&` : "?"}limit=${pageSize}&offset=${page * pageSize}`;
	const { data: wfs } = useApi<WorkflowsResponse>(activityActive ? `/api/workflows${wfQuery}` : null, POLL_MS);
	// The dropdown needs every match, not just the page on screen — that list is
	// id+name only, so it stays cheap.
	const { data: wfNames } = useApi<WorkflowNamesResponse>(activityActive ? `/api/workflows/names${listQuery}` : null, POLL_MS * 4);
	const { data: wfDetail, error: wfDetailErr } = useApi<WorkflowDetailResponse>(
		activityActive && filters.workflow ? `/api/workflows/${filters.workflow}` : null,
		POLL_MS,
	);

	// The whole list in one request: the KPI row adds all of it up, and the table filters it.
	const targetsActive = tab === "targets" && canActivity;
	const [selectedTargetId, setSelectedTargetId] = useState("");
	const { data: targets, error: targetsErr } = useApi<TargetsResponse>(targetsActive ? "/api/targets" : null, TARGETS_POLL_MS);
	const { data: targetDetail, error: targetDetailErr } = useApi<TargetDetailResponse>(
		targetsActive && selectedTargetId ? `/api/targets/${encodeURIComponent(selectedTargetId)}` : null,
		TARGETS_POLL_MS,
	);

	const [syncRefreshKey, setSyncRefreshKey] = useState(0);
	const syncRefresh = useCallback(() => setSyncRefreshKey((k) => k + 1), []);
	const remoteActive = tab === "remote" && canSeeRemoteArea;
	const syncQuery = remoteActive && syncRefreshKey ? `?_=${syncRefreshKey}` : "";
	// The activity table badges and filters scheduled/archived workflows, which
	// only the sync endpoints know about.
	const scheduleViewActive = canRemote;
	const { data: scheduleViewWorkflows } = useApi<SyncRemoteWorkflowsResponse>(
		activityActive && scheduleViewActive ? "/api/sync/remote-workflows" : null,
		POLL_MS * 4,
	);
	const { data: scheduleViewSeries } = useApi<SyncScheduleSeriesResponse>(
		activityActive && scheduleViewActive ? "/api/sync/schedule-series" : null,
		POLL_MS * 4,
	);
	const { data: syncClients } = useApi<SyncClientsResponse>(
		remoteActive && canRemote ? `/api/sync/clients${syncQuery}` : null,
		POLL_MS,
	);
	const { data: linkedDevices } = useApi<LinkedDevicesResponse>(
		remoteActive && canManageDevices ? `/api/device-links/devices${syncQuery}` : null,
		POLL_MS,
	);
	const { data: syncWorkflows } = useApi<SyncRemoteWorkflowsResponse>(
		remoteActive && canRemote ? `/api/sync/remote-workflows${syncQuery}` : null,
		POLL_MS,
	);
	const [selectedRemoteId, setSelectedRemoteId] = useState("");
	const syncDetailPath =
		remoteActive && canRemote && selectedRemoteId
			? `/api/sync/remote-workflows/${encodeURIComponent(selectedRemoteId)}${syncQuery}`
			: null;
	const { data: syncWorkflowDetail } = useApi<SyncRemoteWorkflowDetailResponse>(syncDetailPath, POLL_MS);
	const syncEventsPath =
		remoteActive && canRemote && selectedRemoteId
			? `/api/sync/events?remote_id=${encodeURIComponent(selectedRemoteId)}&limit=30`
			: null;
	const { data: syncEvents } = useApi<SyncEventsResponse>(syncEventsPath, POLL_MS);

	// The list is live: workflows can drop out of range under a reader parked on
	// the last page. Fall back to the new last page instead of showing nothing.
	const total = wfs?.total ?? 0;
	useEffect(() => {
		const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
		setPage((p) => Math.min(p, lastPage));
	}, [total, pageSize]);

	const kinds = (allStats?.byKind ?? stats?.byKind ?? []).map((r) => r.kind);
	const ownActivityEmpty = ownActivityOnly && stats != null && stats.totalInstances === 0;

	// The filter-bar workflow options come from the id+name list, NOT the page on
	// screen — a dropdown that only offered the visible 25 would be a trap. Keep
	// the selected one present even when the date/user filters exclude it.
	const workflowOptions = useMemo<Pick<WorkflowRow, "workflowId" | "name">[]>(() => {
		const list = wfNames?.workflows ?? [];
		if (filters.workflow && !list.some((w) => w.workflowId === filters.workflow)) {
			return [...list, { workflowId: filters.workflow, name: wfDetail?.workflow.name ?? filters.workflow.slice(0, 8) }];
		}
		return list;
	}, [wfNames, filters.workflow, wfDetail]);

	// Picking a workflow brings its detail into view — it renders below the whole
	// list, which on a phone is thousands of pixels down. On a phone the detail
	// also takes the list's place, with a "Back to workflows" control.
	const phone = useMediaQuery(PHONE_QUERY);
	const listPanelRef = useRef<HTMLDivElement>(null);
	const detailPanelRef = useRef<HTMLDivElement>(null);
	const targetsListRef = useRef<HTMLDivElement>(null);
	const targetPanelRef = useRef<HTMLDivElement>(null);
	const [scrollTarget, setScrollTarget] = useState<null | "detail" | "list" | "target" | "targets">(null);
	// Coming from another tab the list above the detail is still empty; scrolling
	// before it loads would leave the detail pushed off the screen.
	const listLoaded = tab === "targets" ? targets !== null : tab !== "activity" || wfs !== null;
	useEffect(() => {
		if (!scrollTarget || !listLoaded) return;
		const panels = { detail: detailPanelRef, list: listPanelRef, target: targetPanelRef, targets: targetsListRef };
		const el = panels[scrollTarget].current;
		setScrollTarget(null);
		if (!el) return;
		const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
	}, [scrollTarget, listLoaded, filters.workflow, selectedTargetId, tab]);

	const selectWorkflow = (id: string) => {
		setFilters((f) => ({ ...f, workflow: id }));
		setScrollTarget(id ? "detail" : phone ? "list" : null);
	};

	const selectTarget = (id: string) => {
		setSelectedTargetId(id);
		setScrollTarget(id ? "target" : phone ? "targets" : null);
	};
	const openTarget = (id: string) => {
		setTab("targets");
		selectTarget(id);
	};
	const openInActivity = (workflowId: string) => {
		setTab("activity");
		setFilters((f) => ({ ...f, workflow: workflowId }));
		setScrollTarget("detail");
	};

	return (
		<>
			<Topbar
				user={user}
				subtitle="· Report Dashboard"
				status={`live · refresh ${(tab === "targets" ? TARGETS_POLL_MS : POLL_MS) / 1000}s`}
				showOrg
				onSignOut={onSignOut}
			/>

			{user.usesDefaultPassword ? (
				<div className="default-pw-banner">
					The seeded admin account still uses the published default password —{" "}
					<ChangePasswordButton /> or invite a replacement admin below.
				</div>
			) : null}

			<main className="shell">
				<nav className="dash-tabs" aria-label="Dashboard sections">
					{canActivity ? <button
						type="button"
						className={`dash-tab${tab === "activity" ? " dash-tab--active" : ""}`}
						onClick={() => setTab("activity")}
					>
						Activity
					</button> : null}
					{canActivity ? <button
						type="button"
						className={`dash-tab${tab === "targets" ? " dash-tab--active" : ""}`}
						onClick={() => setTab("targets")}
					>
						Targets
					</button> : null}
					{canLibrary ? <button
						type="button"
						className={`dash-tab${tab === "library" ? " dash-tab--active" : ""}`}
						onClick={() => setTab("library")}
					>
						Agent Resources
					</button> : null}
					{canUsers ? <button
						type="button"
						className={`dash-tab${tab === "users" ? " dash-tab--active" : ""}`}
						onClick={() => setTab("users")}
					>
						Users
					</button> : null}
					{canSeeRemoteArea ? <button
						type="button"
						className={`dash-tab${tab === "remote" ? " dash-tab--active" : ""}`}
						onClick={() => setTab("remote")}
					>
						Remote control
					</button> : null}
					{canSettings ? <button
						type="button"
						className={`dash-tab${tab === "settings" ? " dash-tab--active" : ""}`}
						onClick={() => setTab("settings")}
					>
						Settings
					</button> : null}
				</nav>

				{tab === "activity" ? (
					<>
						<h1 className="page-title">Activity across the fleet</h1>
						<p className="page-sub">
							{ownActivityOnly ? (
								<>
									<ActivityScopeBadge />
									{" — data from hubs linked to your account"}
								</>
							) : (
								"Workflow runs, steps, token usage and errors reported by every Target instance pointed at this server."
							)}
						</p>

						{statsErr ? <div className="err">{`API error: ${statsErr}`}</div> : null}

						{ownActivityEmpty ? (
							<div className="empty">
								No activity from hubs linked to your account yet. Link a Target hub to this account to see its reporting
								here; events ingested without a linked hub stay hidden under this permission.
							</div>
						) : (
							<>
						<FilterBar
							filters={filters}
							onChange={setFilters}
							users={users?.users ?? []}
							instances={inst?.instances ?? []}
							workflows={workflowOptions}
							kinds={kinds}
							agents={allStats?.agents ?? stats?.agents ?? []}
							sandboxes={allStats?.sandboxes ?? stats?.sandboxes ?? []}
							matched={stats ? stats.totalEvents : null}
						/>

						<div className="kpis">
							<Kpi label="Events" value={stats ? stats.totalEvents.toLocaleString() : "..."} tone="accent" />
							<Kpi label="Instances" value={stats ? stats.totalInstances : "..."} />
							<Kpi label="Workflows" value={stats ? stats.workflows : "..."} />
							<Kpi label="Step failures" value={stats ? stats.failures : "..."} tone={stats && stats.failures ? "danger" : ""} />
							{/* Input is the FULL input — new + cache creation + cache read — which
							    is what the operator's client reports as "in". The compact hint
							    below each is the client's own abbreviation, so the two can be
							    read against each other without arithmetic. */}
							<Kpi
								label="Input tokens"
								value={stats ? stats.usage.inputTokens.toLocaleString() : "..."}
								hint={stats ? compactNumber(stats.usage.inputTokens) : null}
							/>
							<Kpi
								label="Output tokens"
								value={stats ? stats.usage.outputTokens.toLocaleString() : "..."}
								hint={stats ? compactNumber(stats.usage.outputTokens) : null}
							/>
							{/* Null cost means nothing was priced, which is not the same as free. */}
							<Kpi
								label="Est. cost"
								value={stats ? formatUsd(stats.usage.costUsd) : "..."}
								hint={
									stats && stats.usage.unpricedSessions > 0
										? `${stats.usage.unpricedSessions} session${stats.usage.unpricedSessions === 1 ? "" : "s"} without a price rule`
										: null
								}
							/>
						</div>

						<div className="panel wf-list" ref={listPanelRef} hidden={phone && Boolean(filters.workflow)}>
							<h2>Workflows</h2>
							<WorkflowsTable
								workflows={wfs?.workflows ?? null}
								selectedId={filters.workflow}
								onSelect={selectWorkflow}
								onOpenTarget={openTarget}
								remoteWorkflows={scheduleViewWorkflows?.remote_workflows ?? null}
								series={scheduleViewSeries?.series ?? null}
							/>
							<Pagination
								total={wfs ? wfs.total : null}
								page={page}
								pageSize={pageSize}
								shown={wfs?.workflows.length ?? 0}
								onPage={setPage}
								onPageSize={(n) => {
									setPageSize(n);
									setPage(0);
								}}
								label="workflows"
							/>
							<div className="panel-note">Click a workflow to see its steps and events. Honours the filters above.</div>
						</div>

						{filters.workflow ? (
							<div className="panel wf-detail" ref={detailPanelRef}>
								{phone ? (
									<button type="button" className="btn wf-back" onClick={() => selectWorkflow("")}>
										<span aria-hidden="true">←</span> Back to workflows
									</button>
								) : null}
								<h2>Workflow detail</h2>
								<WorkflowDetail detail={wfDetail} error={wfDetailErr} onClose={() => selectWorkflow("")} onOpenTarget={openTarget} />
							</div>
						) : null}

						<div className="panel">
							<h2>Reporting instances (the fleet)</h2>
							<InstancesTable instances={inst?.instances ?? null} />
						</div>

						<div className="grid">
							<div className="panel">
								<h2>Events by kind</h2>
								<Bars rows={stats?.byKind ?? []} keyName="kind" valName="count" keyLabel={kindLabel} keyTip={kindTip} />
								<div className="panel-note">Honours the filters above.</div>
							</div>
							<div className="panel">
								<h2>Client versions</h2>
								<Bars rows={stats?.byVersion ?? []} keyName="version" valName="count" />
							</div>
						</div>

						<div style={{ height: "var(--space-6)" }} />

						<div className="panel">
							<h2>Live event feed</h2>
							<EventFeed events={evs?.events ?? null} />
						</div>
							</>
						)}

					</>
				) : tab === "targets" ? (
					<>
						<h1 className="page-title">Targets</h1>
						<p className="page-sub">
							{ownActivityOnly ? (
								<>
									<ActivityScopeBadge />
									{" — Targets from hubs linked to your account"}
								</>
							) : (
								"Every goal the hubs are working towards: its milestones, the workflows of each, its releases and what it cost."
							)}
						</p>

						{targetsErr ? <div className="err">{`API error: ${targetsErr}`}</div> : null}

						<div className="targets-list" ref={targetsListRef} hidden={phone && Boolean(selectedTargetId)}>
							<TargetsTable targets={targets?.targets ?? null} selectedId={selectedTargetId} onSelect={selectTarget} />
						</div>

						{selectedTargetId ? (
							<div className="panel wf-detail target-detail" ref={targetPanelRef}>
								{phone ? (
									<button type="button" className="btn wf-back" onClick={() => selectTarget("")}>
										<span aria-hidden="true">←</span> Back to Targets
									</button>
								) : null}
								<h2>Target detail</h2>
								<TargetDetail
									// The previous Target's answer stays in the hook until the new one arrives.
									target={targetDetail?.target.targetId === selectedTargetId ? targetDetail.target : null}
									error={targetDetailErr}
									missing={targets !== null && !targets.targets.some((t) => t.targetId === selectedTargetId)}
									onClose={() => selectTarget("")}
									onOpenWorkflow={openInActivity}
								/>
							</div>
						) : null}
					</>
				) : tab === "users" ? (
					<>
						<h1 className="page-title">Users</h1>
						<p className="page-sub">Manage dashboard accounts, invitations, roles and permissions.</p>
						<UsersPanel currentUser={user} catalog={catalog} />
					</>
				) : tab === "library" ? (
					<>
						<h1 className="page-title">Agent Resources</h1>
						<p className="page-sub">
							Create and manage workflow templates, TCP packs and RCI resource sets stored on this server.
						</p>
						<LibraryPanel user={user} />
					</>
				) : tab === "settings" ? (
					<>
						<h1 className="page-title">Settings</h1>
						<p className="page-sub">
							{canPricing && canTelemetry
								? "Token prices used to estimate what each workflow cost, and where telemetry is exported."
								: canPricing
									? "Token prices used to estimate what each workflow cost."
									: "Where this organization exports OpenTelemetry traces and metrics."}
						</p>
						{canPricing ? (
							<PricingPanel
								canEdit={can("pricing.edit")}
								canImport={can("pricing.import")}
								canExport={can("pricing.export")}
							/>
						) : null}
						{canTelemetry ? <OtelPanel canEdit={can("telemetry.write")} /> : null}
					</>
				) : (
					<>
						<h1 className="page-title">Remote control</h1>
						<p className="page-sub">
							Sync clients and create or manage workflows on connected Target machines. Commands are queued for the sync agent to poll.
						</p>

						{canRemote ? <div className="panel" id="sync-clients">
							<h2>Sync clients</h2>
							<div className="panel-note">Target machines registered for remote control. Availability comes from client heartbeats.</div>
							<SyncClientsPanel clients={syncClients?.clients ?? null} />
						</div> : null}

						{canManageDevices ? <div className="panel" id="linked-devices">
							<h2>Linked devices</h2>
							<DevicesPanel devices={linkedDevices?.devices ?? null} onChanged={syncRefresh} />
						</div> : null}

						{canRemote ? <div className="panel" id="sync-remote-workflows">
							<h2>Remote workflows</h2>
							<div className="panel-note">Create and control workflows on connected clients.</div>
							<RemoteWorkflowsPanel
								clients={syncClients?.clients ?? null}
								workflows={syncWorkflows?.remote_workflows ?? null}
								detail={syncWorkflowDetail ?? null}
								events={syncEvents?.events ?? null}
								selectedId={selectedRemoteId}
								onSelect={setSelectedRemoteId}
								onRefresh={syncRefresh}
								permissions={{
									create: canCreateRemote,
									addStep: canAddRemoteStep,
									editStep: canEditRemoteStep,
									manage: canManageRemote,
									execute: canExecuteRemote,
									templatesRead: can("templates.read"),
									pricingRead: can("pricing.read"),
									tcpRead: can("tcp-tools.read"),
									rciRead: can("rci.read"),
								}}
								onOpenInActivity={openInActivity}
							/>
						</div> : null}

					</>
				)}
			</main>
		</>
	);
}
