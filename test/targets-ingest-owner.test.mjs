/**
 * Who may write a Target (docs/targets.md, "Ownership"). Target events carry no
 * workflow_id, so /ingest gives a Target id an owner of its own: a linked account, or,
 * for an unowned Target, the instance that first reported it. Nobody else can replace,
 * log into or remove it; a linked hub can take over an unowned one (its own hub, now
 * linked), as for workflows; and a device whose link ends stops showing its Targets.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { once } from "node:events";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "target-targets-ingest-owner-"));
process.env.TARGET_SERVER_DB = path.join(tmpDir, "t.db");
process.env.TARGET_CONTROL_DB = path.join(tmpDir, "control.db");
process.env.TARGET_DEVICE_LINKING_MODE = "optional";
process.env.TARGET_INGEST_TOKEN = "targets-owner-token";
process.env.PORT = "0";
process.env.HOST = "127.0.0.1";
process.env.TARGET_MAIL_TRANSPORT = "file";
process.env.TARGET_SKIP_UI_STALE_CHECK = "1";

const { server } = await import("../server.mjs");
const db = await import("../db.mjs");
const { hashToken } = await import("../auth.mjs");
if (!server.listening) await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
after(() => {
	server.close();
	db.closeOrgDb(db.DEFAULT_ORG_ID);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

const NOW = "2026-12-17T12:00:00.000Z";
const SECRET_A = "secret-a";
const SECRET_B = "secret-b";
let userA;
let deviceA;
let deviceB;
let sequence = 0;

function linkHub({ requestId, ownerUserId, deviceId, secret }) {
	db.createDeviceLinkRequest({
		id: requestId,
		deviceName: `${requestId} hub`,
		publicKey: `ed25519-${requestId}`,
		scopes: ["ingest:write", "sync:write"],
		pollingCredentialHash: hashToken(`${requestId}-poll`),
		expiresAt: "2027-12-01T00:00:00.000Z",
	});
	db.decideDeviceLinkRequest({ requestId, ownerUserId, decision: "approved", decidedAt: "2026-12-01T00:00:00.000Z" });
	return db.consumeDeviceLinkRequest({
		requestId,
		pollingCredentialHash: hashToken(`${requestId}-poll`),
		deviceId,
		deviceSecretHash: hashToken(secret),
		consumedAt: "2026-12-01T00:00:01.000Z",
	});
}

const hubA = () => ({ instanceId: deviceA.id, headers: { authorization: `Target-Device v1 ${deviceA.id}.${SECRET_A}` } });
const hubB = () => ({ instanceId: deviceB.id, headers: { authorization: `Target-Device v1 ${deviceB.id}.${SECRET_B}` } });
const tokenHub = (instanceId) => ({ instanceId, headers: { authorization: "Bearer targets-owner-token" } });

const event = (kind, data, id = `ev-${++sequence}`) => ({ id, kind, created_at: NOW, data });
const snapshot = (targetId, name, id) => event("target.snapshot", { target_id: targetId, name, status: "active", planner_paused: false, milestones: [] }, id);
const logEntry = (targetId, message, id) => event("target.log", { target_id: targetId, milestone_id: null, kind: "decision", message, created_at: NOW }, id);
const removed = (targetId, id) => event("target.removed", { target_id: targetId }, id);

async function send(hub, events) {
	const res = await fetch(`${base}/ingest`, {
		method: "POST",
		headers: { ...hub.headers, "content-type": "application/json" },
		body: JSON.stringify({ instance_id: hub.instanceId, version: "0.2.0", user: { display_name: "Hub" }, events }),
	});
	assert.equal(res.status, 200);
	const { accepted, rejected } = await res.json();
	return { accepted, rejected: rejected.map((r) => [r.id, r.reason]) };
}

const snapshotRows = (targetId) =>
	db
		.open()
		.prepare("SELECT id FROM events WHERE kind = 'target.snapshot' AND json_extract(data, '$.target_id') = ? ORDER BY received_at, rowid")
		.all(targetId)
		.map((r) => r.id);
const name = (targetId) => db.targetDetail(targetId)?.name ?? null;
const logMessages = (targetId) => db.targetDetail(targetId)?.log.map((l) => l.message) ?? null;

before(() => {
	userA = db.createAuthUser({ email: "owner-a@example.com" });
	const userB = db.createAuthUser({ email: "owner-b@example.com" });
	deviceA = linkHub({ requestId: "req-a", ownerUserId: userA.id, deviceId: "dev-target-a", secret: SECRET_A });
	deviceB = linkHub({ requestId: "req-b", ownerUserId: userB.id, deviceId: "dev-target-b", secret: SECRET_B });
});

test("another account cannot replace, log into or remove a linked hub's Target", async () => {
	assert.deepEqual(await send(hubA(), [snapshot("t-a", "Ada's", "a-snap"), logEntry("t-a", "Ada's decision", "a-log")]), { accepted: ["a-snap", "a-log"], rejected: [] });
	assert.deepEqual(db.targetOwner("t-a"), { exists: true, ownerUserId: userA.id, instanceId: null });

	const steal = await send(hubB(), [snapshot("t-a", "Bob's", "b-snap"), logEntry("t-a", "Bob's decision", "b-log"), removed("t-a", "b-removed")]);
	assert.deepEqual(steal, {
		accepted: [],
		rejected: [
			["b-snap", "target_owner_mismatch"],
			["b-log", "target_owner_mismatch"],
			["b-removed", "target_owner_mismatch"],
		],
	});
	assert.deepEqual(snapshotRows("t-a"), ["a-snap"]);
	assert.equal(name("t-a"), "Ada's", "the unscoped read still serves Ada's Target");
	assert.deepEqual(logMessages("t-a"), ["Ada's decision"]);
});

test("a token hub cannot touch a linked hub's Target either", async () => {
	await send(hubA(), [snapshot("t-a2", "Ada's", "a2-snap")]);
	const res = await send(tokenHub("inst-token-x"), [snapshot("t-a2", "Token's", "x-snap"), logEntry("t-a2", "Token's", "x-log"), removed("t-a2", "x-removed")]);
	assert.deepEqual(res.rejected.map(([, reason]) => reason), ["target_owner_mismatch", "target_owner_mismatch", "target_owner_mismatch"]);
	assert.deepEqual(snapshotRows("t-a2"), ["a2-snap"]);
	assert.deepEqual(logMessages("t-a2"), []);
});

test("an unowned Target belongs to the instance that reported it: another token hub cannot remove or replace it", async () => {
	assert.deepEqual((await send(tokenHub("inst-one"), [snapshot("t-u", "One's", "u-one"), logEntry("t-u", "One's", "u-log")])).rejected, []);
	assert.deepEqual(db.targetOwner("t-u"), { exists: true, ownerUserId: null, instanceId: "inst-one" });
	const other = await send(tokenHub("inst-two"), [snapshot("t-u", "Two's", "u-two"), logEntry("t-u", "Two's", "u-two-log"), removed("t-u", "u-two-removed")]);
	assert.deepEqual(other.rejected.map(([, reason]) => reason), ["target_owner_mismatch", "target_owner_mismatch", "target_owner_mismatch"]);
	assert.deepEqual(snapshotRows("t-u"), ["u-one"]);
	assert.equal(name("t-u"), "One's");

	// Its own instance keeps reporting it as before.
	assert.deepEqual((await send(tokenHub("inst-one"), [snapshot("t-u", "One's v2", "u-one-2")])).rejected, []);
	assert.deepEqual(snapshotRows("t-u"), ["u-one-2"]);
});

test("a re-sent removal is checked like a new one", async () => {
	await send(tokenHub("inst-three"), [snapshot("t-r", "Three's", "r-snap"), removed("t-r", "r-removed")]);
	await send(tokenHub("inst-three"), [snapshot("t-r", "Three's again", "r-snap-2")]);
	assert.deepEqual(snapshotRows("t-r"), ["r-snap-2"]);
	// Another sender replays the removal's id: it is a duplicate, and still refused.
	assert.deepEqual((await send(tokenHub("inst-four"), [removed("t-r", "r-removed")])).rejected, [["r-removed", "target_owner_mismatch"]]);
	assert.deepEqual(snapshotRows("t-r"), ["r-snap-2"]);
});

test("a token hub's Target is taken over when the hub is linked, and its removal then leaves nothing behind", async () => {
	await send(tokenHub("inst-before-link"), [snapshot("t-c", "Before linking", "c-old"), logEntry("t-c", "Before linking", "c-old-log")]);
	assert.deepEqual((await send(hubA(), [snapshot("t-c", "After linking", "c-new"), logEntry("t-c", "After linking", "c-new-log")])).rejected, []);
	assert.deepEqual(snapshotRows("t-c"), ["c-new"], "the unowned snapshot from before the link is replaced");
	assert.deepEqual(db.targetOwner("t-c"), { exists: true, ownerUserId: userA.id, instanceId: null });
	assert.deepEqual(logMessages("t-c"), ["After linking", "Before linking"], "the log keeps the hub's history from before the link");

	// Now owned: the token path is refused, and so is another account.
	assert.equal((await send(tokenHub("inst-before-link"), [snapshot("t-c", "Token again", "c-token")])).rejected.length, 1);
	assert.equal((await send(hubB(), [snapshot("t-c", "Bob's", "c-bob")])).rejected.length, 1);

	await send(hubA(), [removed("t-c", "c-removed")]);
	assert.deepEqual(snapshotRows("t-c"), []);
	assert.equal(db.targetDetail("t-c"), null, "no stale pre-link snapshot comes back");
	assert.equal(db.listTargets().some((t) => t.targetId === "t-c"), false);
});

test("when a device's link ends its Targets stop showing, and their log stays", async () => {
	await send(hubB(), [snapshot("t-b", "Bob's", "bb-snap"), logEntry("t-b", "Bob's", "bb-log")]);
	assert.equal(name("t-b"), "Bob's");
	db.revokeLinkedDevice({ deviceId: deviceB.id, actorUserId: userA.id, reason: "test" });
	assert.deepEqual(snapshotRows("t-b"), []);
	assert.equal(db.targetDetail("t-b"), null);
	assert.equal(db.open().prepare("SELECT COUNT(*) AS n FROM events WHERE id = 'bb-log'").get().n, 1);
	assert.deepEqual(snapshotRows("t-a"), ["a-snap"], "another device's Targets are not touched");

	// The hub, unlinked, falls back to the ingest token: the Target is still its old owner's.
	const fallback = await send(tokenHub("inst-bob-legacy"), [snapshot("t-b", "Bob's via token", "bb-token"), removed("t-b", "bb-token-removed")]);
	assert.deepEqual(fallback.rejected.map(([, reason]) => reason), ["target_owner_mismatch", "target_owner_mismatch"]);
	assert.equal(db.targetDetail("t-b"), null);
});
