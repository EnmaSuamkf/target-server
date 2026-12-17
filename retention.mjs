/**
 * Data retention for the activity events, run in the background of the server.
 *
 * - Plan snapshots: only the newest valid `workflow.plan` of each workflow (per owner)
 *   is kept. Storing a new plan prunes the older ones at once (db.mjs insertEvent). A
 *   boot backfill removes the rest of the history that predates that rule.
 * - Target snapshots: only the newest `target.snapshot` of each Target is kept, and none
 *   once the Target was removed. insertEvent does it as they arrive; the boot backfill
 *   does it for what an older build stored. `target.log` events are kept.
 * - Heartbeats: `heartbeat` events older than TARGET_HEARTBEAT_RETENTION_DAYS (30 by
 *   default) are removed at boot and then hourly.
 *
 * Every delete runs in batches of at most 2000 rows. Between batches the job yields
 * the event loop (so /health keeps answering), passively checkpoints the WAL (so the
 * -wal file stays small) and bumps the org's data version. Events still referenced by a
 * pending otel_outbox row are never removed; nor are `instances` rows or other kinds.
 * There is no VACUUM: freed pages are reused, so the file stops growing.
 */
import { open, runWithOrg, planHasSteps } from "./db.mjs";
import { listOrganizations } from "./control-plane.mjs";
import { bumpDataVersion } from "./data-version.mjs";

export const RETENTION_BATCH_ROWS = 2000;
export const DEFAULT_HEARTBEAT_RETENTION_DAYS = 30;
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** TARGET_HEARTBEAT_RETENTION_DAYS: a positive number of days; anything else means 30. */
export function heartbeatRetentionDays(env = process.env) {
	const raw = env.TARGET_HEARTBEAT_RETENTION_DAYS;
	const days = raw == null || String(raw).trim() === "" ? Number.NaN : Number(raw);
	return Number.isFinite(days) && days > 0 ? days : DEFAULT_HEARTBEAT_RETENTION_DAYS;
}

// A timer, not setImmediate: timers get a turn between batches, so other work runs.
const yieldTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The row a plan backfill keeps for one (workflow, owner): the newest valid snapshot, else the newest row. */
function planRowToKeep(d, workflowId, ownerUserId) {
	const newestFirst = d
		.prepare(
			`SELECT rowid AS rid, data FROM events
			 WHERE kind = 'workflow.plan' AND workflow_id = ? AND owner_user_id IS ?
			 ORDER BY received_at DESC, rowid DESC`,
		)
		.iterate(workflowId, ownerUserId);
	let newest = null;
	for (const row of newestFirst) {
		if (newest === null) newest = row.rid;
		try {
			if (planHasSteps(JSON.parse(row.data ?? "{}"))) return row.rid;
		} catch {
			// Unparseable: not a usable snapshot; keep looking at older rows.
		}
	}
	return newest;
}

/**
 * Removes the rows that `selectSql` finds, in batches, yielding and checkpointing between
 * them. `selectSql` takes `params` followed by the batch size and returns `rid` values.
 */
async function deleteInBatches(orgId, counts, key, selectSql, params, onBatch) {
	for (;;) {
		// Looked up afresh after every pause: the org's handle may have been evicted meanwhile.
		const d = open();
		const rows = d.prepare(selectSql).all(...params, RETENTION_BATCH_ROWS);
		if (rows.length === 0) break;
		const marks = rows.map(() => "?").join(",");
		const removed = d.prepare(`DELETE FROM events WHERE rowid IN (${marks})`).run(...rows.map((r) => r.rid)).changes;
		counts[key] += removed;
		counts.batches += 1;
		bumpDataVersion(orgId);
		onBatch(rows.length);
		open().exec("PRAGMA wal_checkpoint(PASSIVE);");
		await yieldTurn();
		if (removed === 0 || rows.length < RETENTION_BATCH_ROWS) break;
	}
}

const NOT_PENDING_OUTBOX = "NOT EXISTS (SELECT 1 FROM otel_outbox o WHERE o.event_id = e.id AND o.status = 'pending')";

async function backfillPlans(orgId, counts, onBatch) {
	const pairs = open()
		.prepare("SELECT DISTINCT workflow_id AS wf, owner_user_id AS owner FROM events WHERE kind = 'workflow.plan' AND workflow_id IS NOT NULL")
		.all();
	for (const { wf, owner } of pairs) {
		const keep = planRowToKeep(open(), wf, owner);
		if (keep == null) continue;
		await deleteInBatches(
			orgId,
			counts,
			"plans",
			`SELECT e.rowid AS rid FROM events e
			 WHERE e.kind = 'workflow.plan' AND e.workflow_id = ? AND e.owner_user_id IS ? AND e.rowid != ? AND ${NOT_PENDING_OUTBOX}
			 LIMIT ?`,
			[wf, owner, keep],
			onBatch,
		);
	}
}

/**
 * The snapshots that a newer snapshot or a later removal of the same Target replaces,
 * by insertEvent's rule: a linked sender replaces its owner's and the unowned ones; a
 * sender with no owner only the unowned ones of its own instance.
 */
async function backfillTargets(orgId, counts, onBatch) {
	// One EXISTS per kind, each with a literal kind, so both use idx_events_target.
	const replacedBy = (kind) => `EXISTS (
		SELECT 1 FROM events n
		WHERE n.kind = '${kind}' AND json_extract(n.data, '$.target_id') = json_extract(e.data, '$.target_id')
		  AND ((n.owner_user_id IS NOT NULL AND (e.owner_user_id IS NULL OR e.owner_user_id = n.owner_user_id))
		    OR (n.owner_user_id IS NULL AND e.owner_user_id IS NULL AND e.instance_id = n.instance_id))
		  AND (n.received_at > e.received_at OR (n.received_at = e.received_at AND n.rowid > e.rowid)))`;
	await deleteInBatches(
		orgId,
		counts,
		"targets",
		`SELECT e.rowid AS rid FROM events e
		 WHERE e.kind = 'target.snapshot' AND (${replacedBy("target.snapshot")} OR ${replacedBy("target.removed")}) AND ${NOT_PENDING_OUTBOX}
		 LIMIT ?`,
		[],
		onBatch,
	);
}

async function sweepHeartbeats(orgId, counts, cutoffIso, onBatch) {
	await deleteInBatches(
		orgId,
		counts,
		"heartbeats",
		`SELECT e.rowid AS rid FROM events e
		 WHERE e.kind = 'heartbeat' AND e.received_at < ? AND ${NOT_PENDING_OUTBOX}
		 LIMIT ?`,
		[cutoffIso],
		onBatch,
	);
}

/**
 * @returns {{ runOnce(opts?): Promise<object>, start(): void, stop(): void }}
 *   `runOnce({ backfill })` sweeps every organization database. Overlapping runs share one.
 */
export function createRetention({
	log = () => {},
	days = DEFAULT_HEARTBEAT_RETENTION_DAYS,
	now = () => Date.now(),
	orgs = () => listOrganizations(),
	intervalMs = RETENTION_INTERVAL_MS,
	onBatch = () => {},
} = {}) {
	let inFlight = null;
	let timer = null;

	async function sweepOrg(org, { backfill }, totals) {
		const counts = { plans: 0, targets: 0, heartbeats: 0, batches: 0 };
		const orgId = org.id;
		try {
			await runWithOrg(orgId, async () => {
				if (backfill) {
					await backfillPlans(orgId, counts, onBatch);
					await backfillTargets(orgId, counts, onBatch);
				}
				const cutoff = new Date(now() - days * 86_400_000).toISOString();
				await sweepHeartbeats(orgId, counts, cutoff, onBatch);
			});
		} finally {
			// What was removed before a failure is still removed, so it is still counted.
			totals.plans += counts.plans;
			totals.targets += counts.targets;
			totals.heartbeats += counts.heartbeats;
			totals.batches += counts.batches;
		}
	}

	async function execute({ backfill }) {
		const started = performance.now();
		const totals = { plans: 0, targets: 0, heartbeats: 0, batches: 0 };
		for (const org of orgs()) {
			try {
				await sweepOrg(org, { backfill }, totals);
			} catch (err) {
				log(`retention: organization ${org.slug ?? org.id} skipped: ${err.message}`);
			}
		}
		const seconds = ((performance.now() - started) / 1000).toFixed(2);
		log(`retention: plans removed=${totals.plans}, target snapshots removed=${totals.targets}, heartbeats removed=${totals.heartbeats}, batches=${totals.batches}, seconds=${seconds}`);
		return { ...totals, seconds: Number(seconds) };
	}

	function runOnce({ backfill = false } = {}) {
		if (!inFlight) {
			inFlight = execute({ backfill }).finally(() => {
				inFlight = null;
			});
		}
		return inFlight;
	}

	/** Boot: the backfills and heartbeat sweep, then the heartbeat sweep hourly. */
	function start() {
		void runOnce({ backfill: true }).catch((err) => log(`retention: boot run failed: ${err.message}`));
		if (!timer) {
			timer = setInterval(() => {
				void runOnce({ backfill: false }).catch((err) => log(`retention: hourly run failed: ${err.message}`));
			}, intervalMs);
			timer.unref();
		}
	}

	function stop() {
		if (timer) clearInterval(timer);
		timer = null;
	}

	return { runOnce, start, stop };
}
