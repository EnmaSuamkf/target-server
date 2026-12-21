/**
 * The quota recheck command on the operator's command route (contract row S8, consuming S3):
 * `workflow.quota_recheck` is validated like the other commands (a known type, the resume payload
 * shape: an optional step_keys list),
 * needs client.workflows.execute, is refused with 409 capability_unsupported when the hub does not
 * advertise it, is queued for an admin, and stores the hub's ack: its result { resumed, quota_wait }
 * or its error (no_quota_wait), read back on the remote workflow's detail. Runs against the real
 * server, multi-org, like remote-workflow-schedule.test.mjs. Fixtures only.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { outboxDir } from "../mailer.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-quota-recheck-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "default.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_MULTI_ORG = "1";
process.env.TARGET_DEVICE_LINKING_MODE = "required";
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_PUBLIC_URL = "http://127.0.0.1:8901";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";
process.env.TARGET_SUPERUSER_EMAIL = "recheck-su@example.com";

const { server } = await import("../server.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

const RECHECK = "workflow.quota_recheck";
/** The recheck commands among a list of commands (a new remote workflow also has its workflow.create queued). */
const rechecksIn = (commands) => commands.filter((c) => c.type === RECHECK);
/** A hub that advertises the recheck, and one from before it (no entry for it). */
const CURRENT_HUB = ["workflow.create", "step.add", "workflow.pause", "workflow.resume", RECHECK];
const OLDER_HUB = ["workflow.create", "step.add", "workflow.pause", "workflow.resume"];

const json = (method, body, cookie) => ({
	method,
	headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
	body: body == null ? undefined : JSON.stringify(body),
});

async function call(pathname, options = {}) {
	const res = await fetch(`${base}${pathname}`, options);
	const text = await res.text();
	let body = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return { status: res.status, body };
}

function setupTokenFromMail(email) {
	const files = fs
		.readdirSync(outboxDir())
		.filter((f) => f.endsWith(".eml"))
		.sort()
		.reverse();
	for (const f of files) {
		const text = fs.readFileSync(path.join(outboxDir(), f), "utf8");
		if (!text.includes(email)) continue;
		const m = text.match(/\/setup\?token=([A-Fa-f0-9]+)/);
		if (m) return m[1];
	}
	return null;
}

async function setupCookie(token, password) {
	assert.ok(token, "setup token missing");
	const res = await fetch(`${base}/api/auth/setup`, json("POST", { token, password }));
	assert.equal(res.status, 200, await res.clone().text());
	return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

function ed25519PublicValue() {
	const { publicKey } = generateKeyPairSync("ed25519");
	return publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
}

/** Pair a hub with the org of `cookie` and register it with `commands` as its capabilities. */
async function linkedHub(cookie, name, commands) {
	const created = await call(
		"/api/device-links/requests",
		json("POST", {
			contract_version: "device-link/v1",
			device_name: name,
			hub_version: "0.9.0",
			public_key: { algorithm: "ed25519", value: ed25519PublicValue() },
			requested_scopes: ["ingest:write", "sync:write"],
		}),
	);
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const approved = await call(`/api/device-links/requests/${created.body.request_id}/approve`, json("POST", {}, cookie));
	assert.equal(approved.status, 200, JSON.stringify(approved.body));
	const consumed = await call(`/api/device-links/requests/${created.body.request_id}/consume`, {
		method: "POST",
		headers: { authorization: `Target-Link ${created.body.polling_credential}` },
	});
	assert.equal(consumed.status, 201, JSON.stringify(consumed.body));
	const headers = {
		authorization: `Target-Device v1 ${consumed.body.device.id}.${consumed.body.device_secret}`,
		"content-type": "application/json",
	};
	const register = await call("/api/sync/register", {
		method: "POST",
		headers,
		body: JSON.stringify({ name, capabilities: { commands, runners: [{ id: "claude", installed: true }] } }),
	});
	assert.equal(register.status, 201, JSON.stringify(register.body));
	return { id: register.body.client_id, headers };
}

async function provisionOrg(suCookie, { name, slug, adminEmail, password, commands }) {
	const created = await call("/api/platform/orgs", json("POST", { name, slug, admin_email: adminEmail }, suCookie));
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const cookie = await setupCookie(setupTokenFromMail(adminEmail), password);
	const hub = await linkedHub(cookie, `${slug} hub`, commands);
	return { cookie, hub };
}

async function limitedOperator(adminCookie, { email, name, permissions, password }) {
	const role = await call("/api/auth/roles", json("POST", { name, permissions }, adminCookie));
	assert.equal(role.status, 201, JSON.stringify(role.body));
	const invite = await call("/api/auth/users", json("POST", { email, role_id: role.body.role.id }, adminCookie));
	assert.equal(invite.status, 201, JSON.stringify(invite.body));
	const token = new URL(invite.body.invite.setupUrl).searchParams.get("token");
	return setupCookie(token, password);
}

async function createRemote(cookie, body) {
	return call("/api/sync/remote-workflows", json("POST", body, cookie));
}

async function queueCommand(cookie, remoteId, body) {
	return call(`/api/sync/remote-workflows/${remoteId}/commands`, json("POST", body, cookie));
}

async function recheck(cookie, remoteId) {
	return queueCommand(cookie, remoteId, { type: RECHECK, payload: {} });
}

async function detailOf(cookie, remoteId) {
	const detail = await call(`/api/sync/remote-workflows/${remoteId}`, { headers: { cookie } });
	assert.equal(detail.status, 200, JSON.stringify(detail.body));
	return detail.body;
}

/** The hub acks one of its commands over HTTP, with the outcome it has. */
async function ack(hub, commandId, body) {
	return call(`/api/sync/commands/${commandId}/ack`, {
		method: "POST",
		headers: hub.headers,
		body: JSON.stringify(body),
	});
}

const suCookie = await setupCookie(setupTokenFromMail("recheck-su@example.com"), "super-password-recheck");
const orgA = await provisionOrg(suCookie, {
	name: "Recheck Alpha",
	slug: "recheck-alpha",
	adminEmail: "admin-a@recheck.example.com",
	password: "alpha-recheck-pass-12",
	commands: CURRENT_HUB,
});
const orgB = await provisionOrg(suCookie, {
	name: "Recheck Beta",
	slug: "recheck-beta",
	adminEmail: "admin-b@recheck.example.com",
	password: "beta-recheck-pass-12",
	commands: OLDER_HUB,
});

test("an admin queues a recheck on a hub that advertises it: 201, pending, with no outcome yet", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Waiting one" });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const id = created.body.remote_workflow.id;
	const queued = await recheck(orgA.cookie, id);
	assert.equal(queued.status, 201, JSON.stringify(queued.body));
	const cmd = queued.body.command;
	assert.equal(cmd.type, RECHECK);
	assert.equal(cmd.remote_id, id);
	assert.equal(cmd.status, "pending");
	assert.deepEqual(cmd.payload, {});
	assert.equal(cmd.result, null, "no result before the ack");
	assert.equal(cmd.error, null, "no error before the ack");
	const detail = await detailOf(orgA.cookie, id);
	assert.deepEqual(
		rechecksIn(detail.pending_commands).map((c) => c.id),
		[cmd.id],
	);
});

test("validation: an unknown type, a missing type and a payload that is not an object are refused with 400, and nothing is queued", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Validation one" });
	const id = created.body.remote_workflow.id;
	const unknown = await queueCommand(orgA.cookie, id, { type: "workflow.quota_recheck_all", payload: {} });
	assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
	const missing = await queueCommand(orgA.cookie, id, { payload: {} });
	assert.equal(missing.status, 400, JSON.stringify(missing.body));
	const notObject = await queueCommand(orgA.cookie, id, { type: RECHECK, payload: "now" });
	assert.equal(notObject.status, 400, JSON.stringify(notObject.body));
	const detail = await detailOf(orgA.cookie, id);
	assert.deepEqual(rechecksIn(detail.pending_commands), []);
});

test("validation: a recheck takes the resume payload shape: step_keys are kept, other keys dropped, a non-list is refused", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Shape one" });
	const id = created.body.remote_workflow.id;
	const queued = await queueCommand(orgA.cookie, id, { type: RECHECK, payload: { step_keys: ["s1"], other: 1 } });
	assert.equal(queued.status, 201, JSON.stringify(queued.body));
	assert.deepEqual(queued.body.command.payload, { step_keys: ["s1"] });
	const refused = await queueCommand(orgA.cookie, id, { type: RECHECK, payload: { step_keys: "s1" } });
	assert.equal(refused.status, 400, JSON.stringify(refused.body));
});

test("an outcome the event carried is kept when the HTTP ack brings only the status", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Event then ack" });
	const id = created.body.remote_workflow.id;
	const cmdId = (await recheck(orgA.cookie, id)).body.command.id;
	const event = await call("/api/sync/events", {
		method: "POST",
		headers: orgA.hub.headers,
		body: JSON.stringify({
			events: [{ id: `ack-${cmdId}-first`, type: "command.ack", payload: { command_id: cmdId, status: "acked", result: { resumed: false, quota_wait: null } } }],
		}),
	});
	assert.equal(event.status, 200, JSON.stringify(event.body));
	const acked = await ack(orgA.hub, cmdId, { status: "applied" });
	assert.equal(acked.status, 200, JSON.stringify(acked.body));
	const stored = (await detailOf(orgA.cookie, id)).recent_commands.find((c) => c.id === cmdId);
	assert.equal(stored.status, "acked");
	assert.deepEqual(stored.result, { resumed: false, quota_wait: null }, "the event's outcome survives the status-only ack");
});

test("permission: a user without client.workflows.execute is refused with 403, and nothing is queued", async () => {
	const viewer = await limitedOperator(orgA.cookie, {
		email: "recheck-viewer@recheck.example.com",
		name: "Recheck viewer",
		permissions: ["client.read", "client.workflows.create", "client.workflows.manage"],
		password: "recheck-viewer-pass-12",
	});
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Viewer one" });
	const id = created.body.remote_workflow.id;
	const refused = await recheck(viewer, id);
	assert.equal(refused.status, 403, JSON.stringify(refused.body));
	assert.deepEqual(refused.body, { error: "forbidden", permission: "client.workflows.execute" });
	const detail = await detailOf(orgA.cookie, id);
	assert.deepEqual(rechecksIn(detail.pending_commands), []);
});

test("capability: a hub that does not advertise the recheck is refused with 409 capability_unsupported, and nothing is queued", async () => {
	const created = await createRemote(orgB.cookie, { client_id: orgB.hub.id, name: "Older hub one" });
	assert.equal(created.status, 201, JSON.stringify(created.body));
	const id = created.body.remote_workflow.id;
	const refused = await recheck(orgB.cookie, id);
	assert.equal(refused.status, 409, JSON.stringify(refused.body));
	assert.equal(refused.body.error, "capability_unsupported");
	assert.deepEqual(refused.body.required, { command: RECHECK });
	const detail = await detailOf(orgB.cookie, id);
	assert.deepEqual(rechecksIn(detail.pending_commands), []);
	assert.deepEqual(rechecksIn(detail.recent_commands), []);
});

test("the hub's ack { resumed: false, quota_wait } is stored, leaves the queue and is read back on the detail", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Still waiting one" });
	const id = created.body.remote_workflow.id;
	const cmdId = (await recheck(orgA.cookie, id)).body.command.id;
	const nextCheck = new Date(Date.now() + 125_000).toISOString();
	const quotaWait = { state: "waiting", runner: "claude", reason: "five_hour 95% used", checks: 3, next_check_at: nextCheck };
	const acked = await ack(orgA.hub, cmdId, { status: "applied", result: { resumed: false, quota_wait: quotaWait } });
	assert.equal(acked.status, 200, JSON.stringify(acked.body));
	assert.equal(acked.body.status, "acked");
	const detail = await detailOf(orgA.cookie, id);
	assert.deepEqual(rechecksIn(detail.pending_commands), [], "an acked command leaves the queue");
	const stored = detail.recent_commands.find((c) => c.id === cmdId);
	assert.equal(stored.status, "acked");
	assert.deepEqual(stored.result, { resumed: false, quota_wait: quotaWait });
	assert.equal(stored.error, null);
});

test("no_quota_wait is stored as the error of a failed ack, with no result", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Cleared one" });
	const id = created.body.remote_workflow.id;
	const cmdId = (await recheck(orgA.cookie, id)).body.command.id;
	const error = { code: "no_quota_wait", message: "The workflow has no quota wait to recheck." };
	const acked = await ack(orgA.hub, cmdId, { status: "failed", error });
	assert.equal(acked.status, 200, JSON.stringify(acked.body));
	assert.equal(acked.body.status, "failed");
	const stored = (await detailOf(orgA.cookie, id)).recent_commands.find((c) => c.id === cmdId);
	assert.equal(stored.status, "failed");
	assert.equal(stored.result, null);
	assert.deepEqual(stored.error, error);
});

test("resumed true is stored as the result, with no quota wait left", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Resumed one" });
	const id = created.body.remote_workflow.id;
	const cmdId = (await recheck(orgA.cookie, id)).body.command.id;
	const acked = await ack(orgA.hub, cmdId, { status: "applied", result: { resumed: true, quota_wait: null } });
	assert.equal(acked.status, 200, JSON.stringify(acked.body));
	const stored = (await detailOf(orgA.cookie, id)).recent_commands.find((c) => c.id === cmdId);
	assert.deepEqual(stored.result, { resumed: true, quota_wait: null });
	assert.equal(stored.error, null);
});

test("an acked outcome also arrives as a command.ack event: stored once, and an outcome already stored is not overwritten", async () => {
	const created = await createRemote(orgA.cookie, { client_id: orgA.hub.id, name: "Event one" });
	const id = created.body.remote_workflow.id;
	const cmdId = (await recheck(orgA.cookie, id)).body.command.id;
	const first = await call("/api/sync/events", {
		method: "POST",
		headers: orgA.hub.headers,
		body: JSON.stringify({
			events: [{ id: `ack-${cmdId}-1`, type: "command.ack", payload: { command_id: cmdId, status: "acked", result: { resumed: false, quota_wait: null } } }],
		}),
	});
	assert.equal(first.status, 200, JSON.stringify(first.body));
	let stored = (await detailOf(orgA.cookie, id)).recent_commands.find((c) => c.id === cmdId);
	assert.deepEqual(stored.result, { resumed: false, quota_wait: null });
	const second = await call("/api/sync/events", {
		method: "POST",
		headers: orgA.hub.headers,
		body: JSON.stringify({
			events: [{ id: `ack-${cmdId}-2`, type: "command.ack", payload: { command_id: cmdId, status: "acked", result: { resumed: true, quota_wait: null } } }],
		}),
	});
	assert.equal(second.status, 200, JSON.stringify(second.body));
	stored = (await detailOf(orgA.cookie, id)).recent_commands.find((c) => c.id === cmdId);
	assert.deepEqual(stored.result, { resumed: false, quota_wait: null }, "the first outcome stands");
});
