/**
 * The effective status of a remote workflow (docs/quota-wait.md, "The status"): derived on read from its
 * stored status and the hub's quota wait, in the remote list, the remote detail, the series instances and the
 * schedule busy check. The helper is unit-tested; the routes run against the real server, single org, with
 * a sync client registered the way sync-operator.test.mjs does it. Fixtures only, no network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { once } from "node:events";
import { login } from "./helpers.mjs";

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-remote-status-")), "t.db");
process.env.TARGET_SERVER_DB = tmpDb;
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server } = await import("../server.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const db = await import("../db.mjs");
after(() => server.close());

const DAILY = { spec: { kind: "daily", time: "09:00" }, timezone: "Europe/Madrid" };
const HUB_COMMANDS = ["workflow.create", "step.add", "workflow.pause", "workflow.resume", "workflow.quota_recheck", "workflow.set_schedule"];

// --- The rule, unit by unit ---------------------------------------------------------------

test("effectiveRemoteStatus: a wait makes quota_wait, or paused when the operator paused it; everything else reads the stored status", () => {
	const waiting = { pausedByOperator: false };
	const paused = { pausedByOperator: true };
	assert.equal(db.effectiveRemoteStatus("pending", waiting), "quota_wait", "a pending remote with a wait");
	assert.equal(db.effectiveRemoteStatus("running", waiting), "quota_wait", "a running remote with a wait");
	assert.equal(db.effectiveRemoteStatus("pending", paused), "paused", "a wait the operator paused");
	assert.equal(db.effectiveRemoteStatus("running", paused), "paused", "a wait the operator paused, stored as running");
	assert.equal(db.effectiveRemoteStatus("deleting", waiting), "deleting", "deleting stays deleting");
	assert.equal(db.effectiveRemoteStatus("deleting", paused), "deleting", "deleting stays deleting when paused");
	assert.equal(db.effectiveRemoteStatus("pending", null), "pending", "no wait, the stored status");
	assert.equal(db.effectiveRemoteStatus("completed", null), "completed", "no wait, a finished status");
	assert.equal(db.effectiveRemoteStatus(null, null), null, "no stored status and no wait");
});

// --- The routes ---------------------------------------------------------------------------

// Set up in a hook, not at the top level: the tests are registered before the runner starts them.
let cookie = null;
let clientId = null;
let hubAuth = null;
before(async () => {
	cookie = await login(base);
	const registered = await fetch(`${base}/api/sync/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			name: "Effective status hub",
			capabilities: { commands: HUB_COMMANDS, runners: [{ id: "claude", installed: true }] },
		}),
	});
	assert.equal(registered.status, 201);
	const body = await registered.json();
	clientId = body.client_id;
	hubAuth = { authorization: `Bearer ${body.client_token}`, "content-type": "application/json" };
});

async function call(pathname, init = {}) {
	const res = await fetch(`${base}${pathname}`, init);
	const text = await res.text();
	let body = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return { status: res.status, body };
}

const operator = (method, body) => ({
	method,
	headers: { "content-type": "application/json", cookie },
	body: body == null ? undefined : JSON.stringify(body),
});

/** A remote workflow of the hub, with its create command acked so that it has a local id (the hub's workflow id). */
async function linkedRemote(name) {
	const created = await call("/api/sync/remote-workflows", operator("POST", { client_id: clientId, name, agent: "claude" }));
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const id = created.body.remote_workflow.id;
	const detail = await call(`/api/sync/remote-workflows/${id}`, { headers: { cookie } });
	const createCommand = detail.body.pending_commands.find((c) => c.type === "workflow.create");
	assert.ok(createCommand, "the create command is queued");
	const localId = `local-${id}`;
	const acked = await call(`/api/sync/commands/${createCommand.id}/ack`, {
		method: "POST",
		headers: hubAuth,
		body: JSON.stringify({ status: "applied", local_id: localId, remote_id: id }),
	});
	assert.equal(acked.status, 200, JSON.stringify(acked.body));
	return { id, localId };
}

// The hub's wait events (contract row S1) are stored through the ingest path; the owner is none, as for a
// client registered without a device link. The clock moves one second per event, so the newest one wins.
let clock = Date.now() - 3_600_000;
let seq = 0;
const iso = (offsetSeconds) => new Date(Date.now() + offsetSeconds * 1000).toISOString();
function storeQuotaWait(localId, over = {}) {
	clock += 1000;
	const at = new Date(clock).toISOString();
	const data = {
		state: "waiting",
		outcome: null,
		runner: "claude",
		model: "claude-haiku-5-5",
		step_id: "step-1",
		operation: { kind: "agent", phase: "exec", manual: false, branch: null },
		reason: "five_hour 95% used",
		threshold_percent: 90,
		blocking_windows: [{ kind: "five_hour", scope: "account", used_percent: 95, resets_at: iso(3600) }],
		since: iso(-120),
		next_check_at: iso(120),
		last_check_at: iso(-60),
		checks: 1,
		paused_by_operator: false,
		...over,
	};
	const outcome = db.insertEvent("qrs-hub", "0.3.0", { id: `qrs-${++seq}`, kind: "workflow.quota_wait", workflow_id: localId, created_at: at, data }, at, null);
	assert.equal(outcome, "inserted");
}

async function rowOf(id) {
	const list = await call(`/api/sync/remote-workflows?client_id=${clientId}`, { headers: { cookie } });
	assert.equal(list.status, 200, JSON.stringify(list.body));
	return list.body.remote_workflows.find((r) => r.id === id);
}

async function detailOf(id) {
	const detail = await call(`/api/sync/remote-workflows/${id}`, { headers: { cookie } });
	assert.equal(detail.status, 200, JSON.stringify(detail.body));
	return detail.body.remote_workflow;
}

test("a pending remote with a waiting wait reads quota_wait in the list and the detail; the stored status is kept", async () => {
	const { id, localId } = await linkedRemote("Waiting status");
	storeQuotaWait(localId);
	const row = await rowOf(id);
	assert.equal(row.status, "quota_wait");
	assert.equal(row.quotaWait.pausedByOperator, false);
	assert.equal(row.quotaWait.thresholdPercent, 90);
	assert.equal(row.quotaWait.runner, "claude");
	assert.deepEqual(row.quotaWait.blockingWindows.map((w) => [w.kind, w.usedPercent]), [["five_hour", 95]]);
	const detail = await detailOf(id);
	assert.equal(detail.status, "quota_wait");
	assert.deepEqual(detail.quotaWait, row.quotaWait, "the list and the detail carry the same wait");
	assert.equal(db.getRemoteWorkflowById(id).status, "pending", "the stored status is not written");
});

test("the status follows the wait: a pause reads paused, and a cleared wait reads the stored status again", async () => {
	const { id, localId } = await linkedRemote("Pause then clear");
	storeQuotaWait(localId);
	assert.equal((await rowOf(id)).status, "quota_wait");
	storeQuotaWait(localId, { paused_by_operator: true });
	const paused = await rowOf(id);
	assert.equal(paused.status, "paused");
	assert.equal(paused.quotaWait.pausedByOperator, true);
	assert.equal((await detailOf(id)).status, "paused");
	storeQuotaWait(localId, { state: "cleared", outcome: "resumed" });
	const cleared = await rowOf(id);
	assert.equal(cleared.status, "pending", "the stored status again");
	assert.equal(cleared.quotaWait, null);
	assert.equal((await detailOf(id)).status, "pending");
});

test("a remote without a wait keeps its stored status, and deleting stays deleting while a wait is set", async () => {
	const plain = await linkedRemote("Plain status");
	storeQuotaWait(plain.localId, { state: "cleared", outcome: "cancelled" });
	const plainRow = await rowOf(plain.id);
	assert.equal(plainRow.status, "pending");
	assert.equal(plainRow.quotaWait, null);

	const deleting = await linkedRemote("Deleting status");
	storeQuotaWait(deleting.localId);
	const removed = await call(`/api/sync/remote-workflows/${deleting.id}`, { method: "DELETE", headers: { cookie } });
	assert.equal(removed.status, 200, JSON.stringify(removed.body));
	const row = await rowOf(deleting.id);
	assert.equal(row.status, "deleting", "deleting is not replaced by quota_wait");
	assert.ok(row.quotaWait, "the wait is still there");
	assert.equal((await detailOf(deleting.id)).status, "deleting");
});

test("a schedule change during a wait answers 409 remote_workflow_busy with the effective status; it is accepted once the wait clears", async () => {
	const { id, localId } = await linkedRemote("Scheduled waiting");
	const schedule = (body = DAILY) => call(`/api/sync/remote-workflows/${id}/schedule`, operator("PUT", body));

	const first = await schedule();
	assert.equal(first.status, 200, JSON.stringify(first.body));
	const seriesId = first.body.series.id;
	const seriesOf = async () => {
		const series = await call(`/api/sync/schedule-series?client_id=${clientId}`, { headers: { cookie } });
		assert.equal(series.status, 200, JSON.stringify(series.body));
		return series.body.series.find((s) => s.id === seriesId);
	};
	assert.equal((await seriesOf()).instances.find((i) => i.id === id)?.status, "pending", "the instance before the wait");

	storeQuotaWait(localId);
	const busy = await schedule();
	assert.equal(busy.status, 409, JSON.stringify(busy.body));
	assert.deepEqual(busy.body, { error: "remote_workflow_busy", status: "quota_wait" });
	assert.equal((await seriesOf()).instances.find((i) => i.id === id)?.status, "quota_wait", "the series shows the instance held for quota");

	storeQuotaWait(localId, { paused_by_operator: true });
	const pausedBusy = await schedule();
	assert.equal(pausedBusy.status, 409, JSON.stringify(pausedBusy.body));
	assert.deepEqual(pausedBusy.body, { error: "remote_workflow_busy", status: "paused" });

	storeQuotaWait(localId, { state: "cleared", outcome: "cancelled" });
	const again = await schedule({ spec: { kind: "daily", time: "10:00" }, timezone: "Europe/Madrid" });
	assert.equal(again.status, 200, JSON.stringify(again.body));
	assert.equal((await seriesOf()).instances.find((i) => i.id === id)?.status, "pending");
});
