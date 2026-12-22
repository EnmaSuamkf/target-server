/**
 * Recheck now for a quota wait of any harness (milestone 6, contract rows S3, S8, K2, K3), over the real routes
 * with fixture hub responses:
 *  - the recheck is queued for a wait of each harness (claude, codex, copilot) with the same payload as
 *    before: no harness field is added;
 *  - the hub's still-waiting result (`quota_wait` in the command's result) updates the wait the server shows:
 *    its harness and effective threshold, and its checks; an older hub's result leaves both unknown (null);
 *  - a manually paused wait stays paused after a recheck, and a resumed result clears the wait without any
 *    command queued by the server;
 *  - a settings change on the hub shows after its next sync, and the server never resumes a wait on its own;
 *  - the dashboard shows Recheck now only when the hub advertises the command, and sends the run payload.
 * Fixtures only: no real hub, no real account.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test, { after, before } from "node:test";
import { login } from "./helpers.mjs";
import { QUOTA_RECHECK_COMMAND, quotaRecheckAvailable } from "../ui/src/lib/quotaWait.ts";

const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-recheck-harness-")), "t.db");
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

const RECHECK = "workflow.quota_recheck";
const HARNESSES = ["claude", "codex", "copilot"];
const HUB_COMMANDS = ["workflow.create", "step.add", "workflow.pause", "workflow.resume", RECHECK];
const OLDER_HUB_COMMANDS = ["workflow.create", "step.add", "workflow.pause", "workflow.resume"];

const iso = (offsetSeconds) => new Date(Date.now() + offsetSeconds * 1000).toISOString();

/** The one blocking window of each harness (the kinds the hub names). */
const WINDOW = {
	claude: { kind: "five_hour", scope: "account", used_percent: 95, resets_at: iso(3600) },
	codex: { kind: "weekly", scope: "account", used_percent: 93, resets_at: iso(86400) },
	copilot: { kind: "premium_requests", scope: "account", used_percent: 96, resets_at: iso(2_592_000) },
};

/** A hub wait payload (S1 / S2 snake_case, the shape the hub sends with K3 fields), with overrides. */
function waitOf(harness, over = {}) {
	return {
		state: "waiting",
		outcome: null,
		runner: harness,
		model: `${harness}-fixture-model`,
		step_id: "step-1",
		operation: { kind: "agent", phase: "exec", manual: false, branch: null },
		reason: `${WINDOW[harness].kind} ${WINDOW[harness].used_percent}% used`,
		threshold_percent: 90,
		effective_threshold: 90,
		harness,
		blocking_windows: [WINDOW[harness]],
		since: iso(-120),
		next_check_at: iso(120),
		last_check_at: iso(-60),
		checks: 1,
		paused_by_operator: false,
		...over,
	};
}

/** The same wait as an older hub sends it: no harness and no effective threshold. */
function olderHubWait(harness, over = {}) {
	const { harness: _harness, effective_threshold: _effective, ...rest } = waitOf(harness, over);
	return rest;
}

let clock = Date.now() - 3_600_000;
let seq = 0;
/** Stores one hub wait event through the ingest path (no owner, as for a client registered without a device link). */
function storeWait(localId, data) {
	clock += 1000;
	const at = new Date(clock).toISOString();
	const outcome = db.insertEvent("recheck-harness-hub", "0.3.0", { id: `rch-${++seq}`, kind: "workflow.quota_wait", workflow_id: localId, created_at: at, data }, at, null);
	assert.equal(outcome, "inserted");
}

let cookie = null;
let clientId = null;
let hubAuth = null;
let olderClientId = null;
let olderAuth = null;

before(async () => {
	cookie = await login(base);
	const register = async (name, commands) => {
		const res = await fetch(`${base}/api/sync/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name, capabilities: { commands, runners: [{ id: "claude", installed: true }] } }),
		});
		assert.equal(res.status, 201);
		const body = await res.json();
		return { id: body.client_id, auth: { authorization: `Bearer ${body.client_token}`, "content-type": "application/json" } };
	};
	const hub = await register("Recheck harness hub", HUB_COMMANDS);
	clientId = hub.id;
	hubAuth = hub.auth;
	const older = await register("Recheck older hub", OLDER_HUB_COMMANDS);
	olderClientId = older.id;
	olderAuth = older.auth;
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

/** A remote workflow of the hub, its create command acked, so it has a hub workflow id (`local_id`). */
async function linkedRemote(name, client = clientId, auth = hubAuth) {
	const created = await call("/api/sync/remote-workflows", operator("POST", { client_id: client, name, agent: "claude" }));
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const id = created.body.remote_workflow.id;
	const detail = await call(`/api/sync/remote-workflows/${id}`, { headers: { cookie } });
	const createCommand = detail.body.pending_commands.find((c) => c.type === "workflow.create");
	assert.ok(createCommand, "the create command is queued");
	const localId = `local-${id}`;
	const acked = await call(`/api/sync/commands/${createCommand.id}/ack`, {
		method: "POST",
		headers: auth,
		body: JSON.stringify({ status: "applied", local_id: localId, remote_id: id }),
	});
	assert.equal(acked.status, 200, JSON.stringify(acked.body));
	return { id, localId };
}

/** Recheck now, as the dashboard sends it: the command route, the same payload as before. */
async function queueRecheck(id, payload = {}) {
	return call(`/api/sync/remote-workflows/${id}/commands`, operator("POST", { type: RECHECK, payload }));
}

/** The hub acks one of its commands over HTTP, with its outcome (a fixture response). */
async function ackOf(commandId, body) {
	return call(`/api/sync/commands/${commandId}/ack`, { method: "POST", headers: hubAuth, body: JSON.stringify(body) });
}

async function rowOf(id) {
	const list = await call(`/api/sync/remote-workflows?client_id=${clientId}`, { headers: { cookie } });
	assert.equal(list.status, 200, JSON.stringify(list.body));
	return list.body.remote_workflows.find((r) => r.id === id);
}

async function detailOf(id) {
	const detail = await call(`/api/sync/remote-workflows/${id}`, { headers: { cookie } });
	assert.equal(detail.status, 200, JSON.stringify(detail.body));
	return detail.body;
}

/** The types of the commands the server has queued for a remote workflow (pending and recent), create included. */
async function queuedTypes(id) {
	const detail = await detailOf(id);
	return [...detail.pending_commands, ...detail.recent_commands].map((c) => c.type).sort();
}

test("Recheck now queues a recheck for a wait of each harness, with the payload unchanged", async () => {
	for (const harness of HARNESSES) {
		const { id, localId } = await linkedRemote(`Queue ${harness}`);
		storeWait(localId, waitOf(harness));
		const queued = await queueRecheck(id);
		assert.equal(queued.status, 201, JSON.stringify(queued.body));
		const cmd = queued.body.command;
		assert.equal(cmd.type, RECHECK, harness);
		assert.equal(cmd.status, "pending", harness);
		assert.deepEqual(cmd.payload, {}, `the ${harness} recheck carries no harness field: the payload is the same as before`);
		assert.equal(cmd.result, null, "no outcome before the ack");
		assert.equal((await rowOf(id)).quotaWait.harness, harness, "the wait is shown with its harness while the recheck is queued");
	}
});

test("a still-waiting result updates the wait's harness, effective threshold and checks", async () => {
	const { id, localId } = await linkedRemote("Still waiting codex");
	storeWait(localId, waitOf("claude", { effective_threshold: 90, threshold_percent: 90 }));
	const cmd = (await queueRecheck(id)).body.command;
	const result = {
		resumed: false,
		quota_wait: waitOf("codex", { threshold_percent: 85, effective_threshold: 85, checks: 2, last_check_at: iso(-5), reason: "weekly 93% used" }),
	};
	const acked = await ackOf(cmd.id, { status: "applied", result });
	assert.equal(acked.status, 200, JSON.stringify(acked.body));

	const row = await rowOf(id);
	assert.equal(row.quotaWait.harness, "codex");
	assert.equal(row.quotaWait.effectiveThreshold, 85);
	assert.equal(row.quotaWait.thresholdPercent, 85);
	assert.equal(row.quotaWait.checks, 2);
	assert.equal(row.quotaWait.runner, "codex");
	assert.equal(row.status, "quota_wait", "still waiting");
	const detail = await detailOf(id);
	assert.deepEqual(detail.remote_workflow.quotaWait, row.quotaWait, "the list and the detail carry the same wait");
	// The outcome is still read back on the command, as before.
	assert.deepEqual(detail.recent_commands.find((c) => c.id === cmd.id).result, result);
});

test("an older hub's still-waiting result leaves the harness and effective threshold unknown, with no guessed value", async () => {
	const { id, localId } = await linkedRemote("Older hub result");
	storeWait(localId, waitOf("claude"));
	const cmd = (await queueRecheck(id)).body.command;
	const result = { resumed: false, quota_wait: olderHubWait("claude", { checks: 2, last_check_at: iso(-5) }) };
	assert.equal((await ackOf(cmd.id, { status: "applied", result })).status, 200);

	const row = await rowOf(id);
	assert.equal(row.quotaWait.harness, null, "not carried over from the earlier event, not guessed");
	assert.equal(row.quotaWait.effectiveThreshold, null);
	assert.equal(row.quotaWait.thresholdPercent, 90, "the threshold the hub sent still shows");
	assert.equal(row.quotaWait.runner, "claude", "the runner still shows");
	assert.equal(row.quotaWait.checks, 2);
});

test("a manually paused workflow stays paused after a recheck, and the recheck resumes nothing", async () => {
	const { id, localId } = await linkedRemote("Paused recheck");
	storeWait(localId, waitOf("codex", { paused_by_operator: true }));
	assert.equal((await rowOf(id)).status, "paused", "paused before the recheck");

	const cmd = (await queueRecheck(id)).body.command;
	// The hub does not bypass a manual pause: its still-waiting result keeps the pause.
	const result = { resumed: false, quota_wait: waitOf("codex", { paused_by_operator: true, checks: 2, last_check_at: iso(-5) }) };
	assert.equal((await ackOf(cmd.id, { status: "applied", result })).status, 200);

	const row = await rowOf(id);
	assert.equal(row.status, "paused", "still paused after the recheck");
	assert.equal(row.quotaWait.pausedByOperator, true);
	assert.equal(row.quotaWait.harness, "codex");
	assert.equal((await detailOf(id)).remote_workflow.status, "paused");
	assert.deepEqual(await queuedTypes(id), ["workflow.create", RECHECK].sort(), "the server queued no resume");
});

test("a resumed answer does not clear the wait by itself: the hub's cleared report does, and the server queues nothing", async () => {
	const { id, localId } = await linkedRemote("Resumed by recheck");
	storeWait(localId, waitOf("copilot"));
	assert.equal((await rowOf(id)).status, "quota_wait");
	const cmd = (await queueRecheck(id)).body.command;
	assert.equal((await ackOf(cmd.id, { status: "applied", result: { resumed: true, quota_wait: null } })).status, 200);

	// The answer carries no hub time, and the server's ack time is not the hub's clock: the wait stands for now.
	let row = await rowOf(id);
	assert.ok(row.quotaWait, "the wait still shows: a resumed answer is not a clear");
	assert.equal(row.status, "quota_wait");
	assert.deepEqual(await queuedTypes(id), ["workflow.create", RECHECK].sort(), "nothing was queued after the recheck");

	// The hub reports the clear, as it does for every change of a wait.
	storeWait(localId, { ...waitOf("copilot"), state: "cleared", outcome: "resumed" });
	row = await rowOf(id);
	assert.equal(row.quotaWait, null, "the hub's cleared report clears the wait");
	assert.equal(row.status, "pending", "the stored status again; the hub reports its own status change");
	assert.deepEqual(await queuedTypes(id), ["workflow.create", RECHECK].sort(), "still nothing queued by the server");
});

test("a settings change on the hub shows its new effective threshold after the next sync, and the server queues nothing", async () => {
	const { id, localId } = await linkedRemote("Settings change");
	storeWait(localId, waitOf("claude", { threshold_percent: 90, effective_threshold: 90 }));
	assert.equal((await rowOf(id)).quotaWait.effectiveThreshold, 90);

	// The hub's Claude threshold changed to 80 and the wait is reported again at the next sync.
	storeWait(localId, waitOf("claude", { threshold_percent: 80, effective_threshold: 80 }));
	const row = await rowOf(id);
	assert.equal(row.quotaWait.effectiveThreshold, 80, "the new value replaces the old one");
	assert.equal(row.quotaWait.thresholdPercent, 80);
	assert.equal(row.status, "quota_wait", "the usage is still over the new threshold");
	assert.deepEqual(await queuedTypes(id), ["workflow.create"], "the server queued nothing for the change");

	// When the hub clears the wait, the server does not resume it either: it only shows the hub's clear.
	storeWait(localId, { ...waitOf("claude"), state: "cleared", outcome: "resumed" });
	assert.equal((await rowOf(id)).quotaWait, null);
	assert.deepEqual(await queuedTypes(id), ["workflow.create"], "still nothing queued by the server");
});

test("a hub that does not advertise the recheck refuses it with 409, and nothing is queued", async () => {
	const { id } = await linkedRemote("Older hub refuses", olderClientId, olderAuth);
	const refused = await queueRecheck(id);
	assert.equal(refused.status, 409, JSON.stringify(refused.body));
	assert.equal(refused.body.error, "capability_unsupported");
	assert.deepEqual(refused.body.required, { command: RECHECK });
	assert.deepEqual(await queuedTypes(id), ["workflow.create"]);
});

test("the dashboard shows Recheck now only when the hub advertises the command, and sends the run payload with no harness", () => {
	assert.equal(quotaRecheckAvailable([RECHECK, "workflow.resume"], true), true);
	assert.equal(quotaRecheckAvailable(["workflow.resume"], true), false, "hidden when the hub does not advertise it");
	assert.equal(quotaRecheckAvailable([RECHECK], false), false, "hidden without the execute permission");
	assert.equal(quotaRecheckAvailable(undefined, true), false);
	assert.equal(QUOTA_RECHECK_COMMAND, RECHECK);

	const panel = fs.readFileSync(new URL("../ui/src/components/RemoteWorkflowsPanel.tsx", import.meta.url), "utf8");
	assert.match(panel, /const recheckAvailable = selected != null && quotaRecheckAvailable\(selectedClient\?\.capabilities\?\.commands, permissions\.execute\);/);
	assert.match(panel, /\{recheckAvailable \? \(/, "the button is rendered only when the control is available");
	const start = panel.indexOf("const sendRecheck");
	const end = panel.indexOf("}, [selected, recheckBlocked, runPayload, onRefresh]);", start);
	assert.ok(start > 0 && end > start, "the send is found");
	const send = panel.slice(start, end);
	assert.match(send, /enqueueRemoteCommand\(selected\.id, \{ type: QUOTA_RECHECK_COMMAND, payload: runPayload\(\) \}\)/);
	assert.doesNotMatch(send, /harness/i, "no harness is sent with the recheck");
});
