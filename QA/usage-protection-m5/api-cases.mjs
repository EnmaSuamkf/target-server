#!/usr/bin/env node
/**
 * Usage protection, milestone 5 (Target "Usage protection"): the API QA cases C1, C4 and C5 for the
 * GitHub Copilot quota wait on the dashboard server (docs/quota-wait.md, docs/remote-sync.md "Quota recheck").
 *
 *   QA_BASE_URL=http://127.0.0.1:8990 QA_HUB_URL=http://127.0.0.1:8993 \
 *   QA_HUB_CONFIG=/tmp/target-qa-8993/target/config.json QA_HOME=/tmp/target-qa-8993 \
 *   node QA/usage-protection-m5/api-cases.mjs
 *
 * Environment (all four are required; there are no defaults, so a run without them refuses, exit 2):
 *   QA_BASE_URL   the throwaway server, http://127.0.0.1:8990 (or localhost)
 *   QA_HUB_URL    the throwaway hub, http://127.0.0.1:8993 (or localhost)
 *   QA_HUB_CONFIG the throwaway hub's config.json, with its admin token: must be $QA_HOME/target/config.json
 *   QA_HOME       the throwaway hub's home, under /tmp
 *
 * Safety. It runs against the THROWAWAY stack only and refuses (exit 2) otherwise, before any request:
 *   - the server must be http://127.0.0.1:8990 (or localhost), the hub http://127.0.0.1:8993;
 *     any production host, any https, and ports 8893 and 8890 (the live hub and broker) are refused;
 *   - QA_HOME and the hub config must be under /tmp, and the config must be the one of QA_HOME;
 *   - the hub's admin token is read from that config file and never printed or written.
 * It starts nothing: it does not start the server or the hub, and it never runs a real agent. No copilot
 * run is started anywhere: a copilot run would use a real Copilot account.
 *
 * What it does, every run:
 *   0. guards; a sign-in to the server as the seeded QA admin; a probe of the throwaway hub with its admin
 *      token (GET /api/settings/quota); a cleanup of the QA- records left by earlier runs (before);
 *   1. C1: a copilot wait through the hub's reports (/ingest with the QA ingest token): it starts, is
 *      updated, and clears (resumed); a plan snapshot with a copilot quota_wait sets and clears the wait;
 *      the server's answers carry no secret;
 *   2. C4: a copilot remote workflow of a fixture hub (a sync client registered here, which claims its
 *      commands and acks them as the hub does). The fixture reports the copilot wait. A recheck sent while
 *      the usage is over is queued with the resume payload (step_keys), answered resumed: false with the
 *      copilot wait, and launches nothing. After the usage is renewed, the next recheck is answered
 *      resumed: true and the fixture reports one launch: exactly one launch is counted;
 *   3. C5: an invalid_reset copilot wait (no reset time, a bounded next check) is shown as waiting with
 *      its window kind as the hub sent it; a failed milestone whose workflow waits for quota reads
 *      running, and a failed milestone whose workflow failed stays failed;
 *   4. cleanup of the QA- records (remote workflows, Targets) after the run, and again before the run for
 *      the records of earlier runs. Only names that start with QA- are touched.
 *
 * Limit (said in the results too): the launch of C4 is the one the fixture hub reports. It shows that the
 * server counts a launch once and that a recheck over the threshold launches nothing; the hub's own
 * launch-once logic runs on the real hub in usage-protection-m3 (C8).
 *
 * The launch count: the number of `step.started` events with `phase: "exec"` the hub reported for the
 * workflow (GET /api/events?workflow=<local id>&kind=step.started).
 *
 * Output: `PASS C<n>.<k> <title>` or `FAIL C<n>.<k> <title>: <reason>` per check, then
 * `QA SUMMARY planned=<n> passed=<n> failed=<m>`. A check that did not run counts as failed. The details,
 * every secret masked, go to api-results.json next to this file. Exit code 0 only when failed=0; 1 otherwise;
 * 2 when it refuses to run.
 *
 * Plain Node >= 24, built-ins only.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "api-results.json");

// --- Guards: the throwaway stack, or nothing -------------------------------------------

function refuse(message) {
	process.stderr.write(`api-cases.mjs: refusing to run: ${message}\n`);
	process.exit(2);
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
/** The live hub and broker: never used by QA, whatever the environment says. */
const LIVE_PORTS = new Set(["8893", "8890"]);

function required(name) {
	const value = process.env[name];
	if (value === undefined || value.trim() === "") refuse(`${name} is not set: the throwaway stack's environment is required`);
	return value.trim();
}

function localOrigin(name, value, port) {
	const url = URL.canParse(value) ? new URL(value) : null;
	if (!url) refuse(`${name} is not a URL`);
	if (url.protocol !== "http:") refuse(`${name} must be the throwaway stack over http on 127.0.0.1 (got ${url.protocol}//${url.host})`);
	if (!LOCAL_HOSTS.has(url.hostname)) refuse(`${name} must be 127.0.0.1 or localhost (got ${url.hostname}): production is never used`);
	if (LIVE_PORTS.has(url.port)) refuse(`${name} uses port ${url.port}, the live hub or broker: never used by QA`);
	if (url.port !== port) refuse(`${name} must use port ${port} (got ${url.port || "80"})`);
	return url.origin;
}

const SERVER = localOrigin("QA_BASE_URL", required("QA_BASE_URL"), "8990");
const HUB = localOrigin("QA_HUB_URL", required("QA_HUB_URL"), "8993");
const QA_HOME = path.resolve(required("QA_HOME"));
if (!QA_HOME.startsWith("/tmp/")) refuse(`QA_HOME must be under /tmp (got ${QA_HOME})`);
const HUB_HOME = path.join(QA_HOME, "target");
const HUB_CONFIG = path.resolve(required("QA_HUB_CONFIG"));
if (HUB_CONFIG !== path.join(HUB_HOME, "config.json")) refuse(`QA_HUB_CONFIG must be ${path.join(HUB_HOME, "config.json")}`);
if (Number(process.versions.node.split(".")[0]) < 24) refuse(`Node 24 or later is needed (this is ${process.version})`);
if (!fs.existsSync(HUB_CONFIG)) refuse(`${HUB_CONFIG} does not exist (is the throwaway hub set up?)`);
if (fs.realpathSync(HUB_CONFIG) !== HUB_CONFIG) refuse(`${HUB_CONFIG} is a link to another place`);

const HUB_CONFIG_JSON = (() => {
	let config;
	try {
		config = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8"));
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
	if (typeof config.adminToken !== "string" || config.adminToken === "") refuse(`no adminToken in ${HUB_CONFIG}`);
	if (config.port !== undefined && String(config.port) !== new URL(HUB).port) refuse(`${HUB_CONFIG} is of a hub on port ${config.port}, not of ${HUB}`);
	return config;
})();

// --- Constants -------------------------------------------------------------------------

/** The seeded QA admin and ingest token of the throwaway server (the same seed as usage-protection-m3). */
const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";
const INGEST_TOKEN = "qa-ingest-8990";
const HUB_ADMIN_TOKEN = HUB_CONFIG_JSON.adminToken;

/** Unique to this run: every QA- name carries it. */
const RUN_ID = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const qa = (name) => `QA-${name}-${RUN_ID}`;
/** The instance the fixture reports come from: the reads of this run are the only ones that count it. */
const INSTANCE = `QA-usage-m5-${RUN_ID}`;

const REQUEST_TIMEOUT_MS = 20_000;
const WAIT_BUDGET_MS = 60_000;
const POLL_MS = 1_000;
const REPLY_TEXT = "Reply exactly QA-OK. Do not use any tool.";
/** The commands a fixture hub advertises: the copilot recheck among the run commands it has always had. */
const FIXTURE_COMMANDS = ["workflow.create", "step.add", "workflow.start", "workflow.pause", "workflow.resume", "workflow.delete", "workflow.quota_recheck"];
const RECHECK = "workflow.quota_recheck";
const RUN_TYPES = new Set(["workflow.start", "workflow.resume", "workflow.restart"]);
/** A copilot monthly reset, a month ahead: a real reset time, in the future. */
const RESET_AT = () => new Date(Date.now() + 20 * 24 * 3600_000).toISOString();

// --- Checks ----------------------------------------------------------------------------

/** Every check, in order. A check is PASS or FAIL; one that does not run is FAIL too. */
const CHECKS = [
	["C1.1", "sync: a copilot wait starts; the workflow shows quota_wait and every field of the wait the hub sent"],
	["C1.2", "sync: an updated copilot wait (ai_credits, checks 2) replaces the first one in the workflow object"],
	["C1.3", "sync: a cleared copilot wait (resumed) leaves quotaWait null, and the next status event sets running"],
	["C1.4", "sync: a plan with a copilot quota_wait gives the status and the same wait; a later plan with null clears it"],
	["C1.5", "no secret appears in any answer the copilot reads gave"],
	["C4.1", "still over the threshold: the recheck is queued with the resume payload, acked resumed false with the copilot wait, and nothing is launched"],
	["C4.2", "after renewal: the recheck is acked resumed true, the wait clears, and exactly one launch is counted"],
	["C5.1", "invalid_reset: shown as waiting with its bounded next check, its window kind as sent, and no reset time"],
	["C5.2", "no false milestone failure: a failed milestone whose workflow waits for quota reads running; a failed workflow's milestone stays failed"],
];

// --- Masking: everything written or printed goes through here --------------------------

const secrets = new Set([ADMIN_PASSWORD, INGEST_TOKEN, HUB_ADMIN_TOKEN]);
const addSecret = (value) => {
	if (typeof value === "string" && value.length >= 8) secrets.add(value);
};
const SECRET_KEY = /secret|token|password|authorization|cookie|credential|setupurl/i;

function maskText(text) {
	let out = String(text);
	for (const value of secrets) out = out.split(value).join("***");
	return out
		.replace(/\bsync_[0-9a-f]{16,}/gi, "***")
		.replace(/\b(Bearer\s+)[\w.~+/=-]{6,}/gi, "$1***")
		.replace(/target_auth=[^;\s"]+/g, "target_auth=***")
		.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (email) => (email === ADMIN_EMAIL ? email : "***@***"));
}

function maskDeep(value, key = "") {
	if (typeof value === "string") return SECRET_KEY.test(key) && value !== "" ? "***" : maskText(value);
	if (Array.isArray(value)) return value.map((item) => maskDeep(item, key));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, k)]));
	return value;
}

const say = (line) => process.stdout.write(`${maskText(line).replace(/\s*\n\s*/g, " ").trim()}\n`);

// --- Results ---------------------------------------------------------------------------

const results = {
	runId: RUN_ID,
	startedAt: new Date().toISOString(),
	finishedAt: null,
	server: SERVER,
	hub: HUB,
	summary: null,
	checks: CHECKS.map(([id, title]) => ({ id, title, ok: null, detail: "not reached" })),
	measures: { launches: {}, timingsMs: {} },
	created: [],
	linking: { hub: null },
	cleanup: { before: null, after: null },
	notes: [
		"The copilot cases (C1, C4, C5) drive the server through its API. C1 and C5 report the wait through /ingest, as the hub does. C4 uses a fixture hub (a sync client of this run): no copilot run is started, because a real Copilot run would use a real account.",
		"The C4 launch is the one the fixture hub reports. It shows that the server counts a launch once and that a recheck over the threshold launches nothing; the hub's own launch-once logic is covered on the real hub by usage-protection-m3 (C8).",
	],
};
const outcomeOf = (id) => {
	const rec = results.checks.find((c) => c.id === id);
	if (!rec) throw new Error(`unknown check ${id}`);
	return rec;
};

function writeResults() {
	try {
		fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(maskDeep(results), null, 2)}\n`);
	} catch (err) {
		process.stderr.write(`could not write ${RESULTS_FILE}: ${String(err)}\n`);
	}
}

// --- Small helpers ---------------------------------------------------------------------

class CaseFailure extends Error {}
/** A condition a check must meet: its message is the reason the check failed. */
function expect(condition, message) {
	if (!condition) throw new CaseFailure(message);
}
function expectDeep(actual, expected, what) {
	expect(isDeepStrictEqual(actual, expected), `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const iso = (offsetSeconds = 0) => new Date(Date.now() + offsetSeconds * 1000).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs, intervalMs = POLL_MS) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) return null;
		await sleep(intervalMs);
	}
}

/** One JSON request. `cookie` is the server session; `bearer` a token (hub admin, ingest, sync client). */
async function request(origin, method, route, { body, cookie, bearer } = {}) {
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (cookie) headers.cookie = cookie;
	if (bearer) headers.authorization = `Bearer ${bearer}`;
	let res;
	let text = "";
	try {
		res = await fetch(new URL(route, origin), {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		text = await res.text();
	} catch (err) {
		throw new Error(`${method} ${route} got no answer (${err?.cause?.code ?? err?.name ?? "error"})`);
	}
	let json = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = null;
	}
	return { status: res.status, json, setCookie: res.headers.getSetCookie() };
}

let session = null;
const server = (method, route, body) => request(SERVER, method, route, { cookie: session, body });
const hub = (method, route, body) => request(HUB, method, route, { bearer: HUB_ADMIN_TOKEN, body });
const syncClient = (token, method, route, body) => request(SERVER, method, route, { bearer: token, body });

/** The hub's reports, as /ingest takes them (the QA ingest token, the QA instance). */
async function ingest(events) {
	const res = await request(SERVER, "POST", "/ingest", {
		bearer: INGEST_TOKEN,
		body: { instance_id: INSTANCE, version: "0.0.0-qa", user: { display_name: "QA-user" }, events },
	});
	const ids = events.map((e) => e.id);
	expect(res.status === 200 && isDeepStrictEqual(res.json?.accepted, ids) && (res.json?.rejected ?? []).length === 0, `/ingest did not accept ${ids.length} events: HTTP ${res.status} ${JSON.stringify(res.json ?? null)}`);
}

let eventSeq = 0;
/** A hub event, as the hub reports one. `at` is seconds from now. */
const ev = (kind, workflowId, data, at = 0) => ({ id: `${RUN_ID}-e${String(++eventSeq).padStart(4, "0")}`, kind, workflow_id: workflowId, created_at: iso(at), data });

/** A copilot wait as the hub reports it (contract row S1, snake_case): a monthly premium-requests window over the threshold. */
const copilotWait = (over = {}) => ({
	state: "waiting",
	outcome: null,
	runner: "copilot",
	model: "copilot-qa-model",
	step_id: "QA-step",
	operation: { kind: "agent", phase: "exec", manual: false, branch: null },
	reason: "premium_requests 96% used",
	threshold_percent: 90,
	blocking_windows: [{ kind: "premium_requests", scope: "account", used_percent: 96, resets_at: RESET_AT() }],
	since: iso(-120),
	next_check_at: iso(600),
	last_check_at: iso(-60),
	checks: 1,
	paused_by_operator: false,
	...over,
});

/** The same wait as the dashboard's quotaWait (contract row S6, camelCase). */
function viewOf(d) {
	return {
		runner: d.runner,
		model: d.model,
		stepId: d.step_id,
		operation: { ...d.operation },
		reason: d.reason,
		thresholdPercent: d.threshold_percent,
		blockingWindows: d.blocking_windows.map((w) => ({ kind: w.kind, scope: w.scope, usedPercent: w.used_percent, resetsAt: w.resets_at })),
		since: d.since,
		nextCheckAt: d.next_check_at,
		lastCheckAt: d.last_check_at,
		checks: d.checks,
		pausedByOperator: d.paused_by_operator,
	};
}

const planData = (status, quotaWait) => ({ name: "QA plan", status, status_manual: false, recovery_model: null, steps: [], quota_wait: quotaWait });

async function serverWorkflow(workflowId) {
	const res = await server("GET", `/api/workflows/${encodeURIComponent(workflowId)}`);
	return res.status === 200 ? (res.json?.workflow ?? null) : null;
}

async function remoteDetail(remoteId) {
	const res = await server("GET", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}`);
	return res.status === 200 ? res.json : null;
}

/** The exec-phase `step.started` events reported for one workflow: one per launch of its step. */
async function launches(localId) {
	const res = await server("GET", `/api/events?workflow=${encodeURIComponent(localId)}&kind=step.started&limit=200`);
	expect(res.status === 200, `GET /api/events for ${localId}: HTTP ${res.status}`);
	return (res.json?.events ?? []).filter((e) => e.data?.phase === "exec").length;
}

/** A secret in an answer is a failed check: the token and password values, and any sync token shape. */
function assertNoSecret(label, value) {
	const text = JSON.stringify(value ?? null);
	for (const secret of secrets) expect(!text.includes(secret), `${label}: a secret appears in the answer`);
	expect(!/sync_[0-9a-f]{16,}/i.test(text), `${label}: a sync token appears in the answer`);
}

// --- Setup: the server session, the throwaway hub probed ----------------------------------

async function signIn() {
	const res = await request(SERVER, "POST", "/api/auth/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
	expect(res.status === 200, `sign in as ${ADMIN_EMAIL}: HTTP ${res.status}`);
	expect(!res.json?.selectOrg, "the server asked to pick an organisation (a single-org QA server was expected)");
	const pair = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	expect(pair, "no target_auth session cookie in the sign-in answer");
	addSecret(pair.slice("target_auth=".length));
	session = pair;
}

/** The throwaway hub answers with its admin token: the linked hub is up and is the QA one. */
async function probeHub() {
	const res = await hub("GET", "/api/settings/quota");
	expect(res.status === 200, `the throwaway hub did not answer its settings with the admin token: HTTP ${res.status}`);
	results.linking.hub = { url: HUB, settingsStatus: res.status };
}

// --- Fixture hub: a sync client of this run ---------------------------------------------

/** Registers a fixture sync client (a hub stand-in) and keeps its token: the cases claim and ack with it. */
async function registerClient(name) {
	const res = await request(SERVER, "POST", "/api/sync/register", { body: { name: qa(name), capabilities: { commands: FIXTURE_COMMANDS } } });
	expect(res.status === 201 && res.json?.client_token, `register the fixture client ${name}: HTTP ${res.status}`);
	addSecret(res.json.client_token);
	results.created.push({ what: "sync client (fixture)", name: qa(name), id: res.json.client_id });
	return { id: res.json.client_id, token: res.json.client_token, name: qa(name) };
}

async function claim(client, limit = 50) {
	const res = await syncClient(client.token, "GET", `/api/sync/commands?limit=${limit}`);
	expect(res.status === 200, `claim the commands of ${client.name}: HTTP ${res.status}`);
	return res.json?.commands ?? [];
}

async function ackCommand(client, commandId, body) {
	const res = await syncClient(client.token, "POST", `/api/sync/commands/${encodeURIComponent(commandId)}/ack`, body);
	expect(res.status === 200, `ack ${commandId}: HTTP ${res.status} ${JSON.stringify(res.json)}`);
	return res.json;
}

/**
 * Claims the fixture's commands one at a time until one matches, and returns it: the caller acks it. Every
 * claimed command that does not match is acked "applied" here, as the hub does, so a stray command never
 * blocks the queue. The server hands a remote's next command only after the previous sequence is acked or
 * failed, so a claimed-but-unacked command would stop every later one. One command per claim keeps the acks
 * in the order the server hands them out.
 */
async function claimUntil(client, predicate) {
	for (let round = 0; round < 50; round += 1) {
		const [command] = await claim(client, 1);
		if (!command) return null;
		if (predicate(command)) return command;
		await ackCommand(client, command.id, { status: "applied" });
	}
	return null;
}

/**
 * A remote workflow of the fixture hub, linked to the hub's workflow id: the fixture claims the queued
 * commands and acks them, and acks the create with the local id, as the hub does. It keeps going until the
 * create is acked with the local id AND the remote has no pending command left (the step.add the create
 * queued is acked too), so no command of this remote is still pending or delivered when the cases start.
 */
async function linkRemote(client, label, localId) {
	const created = await server("POST", "/api/sync/remote-workflows", {
		client_id: client.id,
		name: qa(label),
		agent: "copilot",
		steps: [{ description: REPLY_TEXT, use_subagent: false }],
	});
	expect(created.status === 201 && created.json?.remote_workflow?.id, `create ${label}: HTTP ${created.status} ${JSON.stringify(created.json)}`);
	const remoteId = created.json.remote_workflow.id;
	results.created.push({ what: "remote workflow (fixture)", name: qa(label), id: remoteId, clientId: client.id });
	const linked = await waitFor(async () => {
		for (const command of await claim(client)) {
			const body = command.type === "workflow.create" && command.remote_id === remoteId ? { status: "applied", local_id: localId, remote_id: remoteId } : { status: "applied" };
			await ackCommand(client, command.id, body);
		}
		const detail = await remoteDetail(remoteId);
		const acked = detail?.remote_workflow?.local_id === localId;
		return acked && (detail.pending_commands ?? []).length === 0 ? detail : null;
	}, WAIT_BUDGET_MS);
	expect(linked, `${label}: the create was not acked with its local id, or a command of the remote is still pending, within ${WAIT_BUDGET_MS / 1000} s`);
	const stepKey = linked.steps?.[0]?.step_key;
	expect(stepKey, `${label}: the step is not on the server`);
	return { remoteId, stepKey };
}

// --- Cleanup: QA- records only -----------------------------------------------------------

const isQa = (name) => typeof name === "string" && name.startsWith("QA-");

/**
 * Deletes the QA- records: the remote workflows (a fixture client of this run acks its delete), and the
 * Targets named QA- on the server (a target.removed report) and on the throwaway hub (best effort).
 * Records of earlier runs whose client is gone stay in `deleting`: the server has no route to drop them.
 */
async function cleanup(when) {
	const report = { when, remotes: [], targets: [], hubTargets: [] };
	const listed = await server("GET", "/api/sync/remote-workflows");
	for (const remote of (listed.json?.remote_workflows ?? []).filter((r) => isQa(r.name))) {
		const del = await server("DELETE", `/api/sync/remote-workflows/${encodeURIComponent(remote.id)}`);
		const own = state.clients.find((c) => c.id === remote.client_id);
		let removed = null;
		if (own && del.status < 300) {
			// The client of this run acks its workflow.delete (claim and ack, in rounds), until the remote is gone.
			removed = await waitFor(async () => {
				for (const command of await claim(own)) await ackCommand(own, command.id, { status: "applied" });
				return (await server("GET", `/api/sync/remote-workflows/${encodeURIComponent(remote.id)}`)).status === 404 ? true : null;
			}, WAIT_BUDGET_MS);
		}
		report.remotes.push({ name: remote.name, delete: del.status, removed: Boolean(removed), ownClient: Boolean(own) });
	}
	const targets = await server("GET", "/api/targets");
	for (const target of (targets.json?.targets ?? []).filter((t) => isQa(t.name))) {
		await ingest([{ id: `${RUN_ID}-target-removed-${target.targetId}`, kind: "target.removed", created_at: iso(), data: { target_id: target.targetId } }]);
		report.targets.push({ name: target.name, removed: true });
	}
	const hubTargets = await hub("GET", "/api/targets");
	for (const target of hubTargets.status === 200 ? (hubTargets.json?.targets ?? []).filter((t) => isQa(t.name)) : []) {
		const id = target.id ?? target.targetId;
		const del = await hub("DELETE", `/api/targets/${encodeURIComponent(id)}`);
		report.hubTargets.push({ name: target.name, delete: del.status });
	}
	if (hubTargets.status !== 200) report.hubTargets.push({ listed: false, status: hubTargets.status });
	return report;
}

// --- Cases -----------------------------------------------------------------------------

const state = {
	/** Every fixture client this run registered: cleanup acks their deletes. */
	clients: [],
	c1Seen: [],
	c4: null,
};

async function caseC1() {
	const WF = qa("WF-C1-copilot");
	const PLAN = qa("WF-C1-plan");
	const wait = copilotWait();
	await check("C1.1", async () => {
		await ingest([
			ev("workflow.created", WF, { name: qa("C1") }, -40),
			ev("workflow.status_changed", WF, { from: null, to: "quota_wait" }, -35),
			ev("workflow.quota_wait", WF, wait, -30),
		]);
		const row = await serverWorkflow(WF);
		expect(row, "the workflow is not on the server");
		expect(row.status === "quota_wait", `status is ${row.status}`);
		expectDeep(row.quotaWait, viewOf(wait), "quotaWait");
		state.c1Seen.push(row);
		return `status quota_wait; runner copilot; premium_requests 96% of threshold 90; checks 1; next check ${wait.next_check_at}`;
	});
	await check("C1.2", async () => {
		const updated = copilotWait({
			checks: 2,
			last_check_at: iso(-5),
			reason: "ai_credits 92% used",
			blocking_windows: [{ kind: "ai_credits", scope: "account", used_percent: 92, resets_at: RESET_AT() }],
		});
		await ingest([ev("workflow.quota_wait", WF, updated, -20)]);
		const row = await serverWorkflow(WF);
		expect(row?.status === "quota_wait", `status is ${row?.status}`);
		expectDeep(row.quotaWait, viewOf(updated), "quotaWait after the update");
		state.c1Seen.push(row);
		return "checks 2; ai_credits 92%; the first wait is replaced";
	});
	await check("C1.3", async () => {
		await ingest([
			ev("workflow.quota_wait", WF, { ...wait, state: "cleared", outcome: "resumed" }, -10),
			ev("workflow.status_changed", WF, { from: "quota_wait", to: "running" }, -5),
		]);
		const row = await serverWorkflow(WF);
		expect(row?.quotaWait === null, `quotaWait after the clear: ${JSON.stringify(row?.quotaWait)}`);
		expect(row?.status === "running", `status after the next status event: ${row?.status}`);
		state.c1Seen.push(row);
		return "quotaWait null; status running";
	});
	await check("C1.4", async () => {
		const planWait = copilotWait({ checks: 3 });
		await ingest([ev("workflow.plan", PLAN, planData("quota_wait", planWait), -30)]);
		const set = await serverWorkflow(PLAN);
		expect(set?.status === "quota_wait", `status from the plan is ${set?.status}`);
		expectDeep(set.quotaWait, viewOf(planWait), "quotaWait from the plan");
		await ingest([ev("workflow.plan", PLAN, planData("running", null), -10)]);
		const cleared = await serverWorkflow(PLAN);
		expect(cleared?.quotaWait === null, `quotaWait after the plan with null: ${JSON.stringify(cleared?.quotaWait)}`);
		expect(cleared?.status === "running", `status after the plan: ${cleared?.status}`);
		state.c1Seen.push(set, cleared);
		return "a plan with a copilot quota_wait sets the wait; a later plan with null clears it";
	});
	await check("C1.5", async () => {
		for (const [index, row] of state.c1Seen.entries()) assertNoSecret(`copilot read ${index + 1}`, row);
		return `${state.c1Seen.length} copilot answers checked: no secret`;
	});
}

async function caseC4() {
	const client = await registerClient("client-C4");
	state.clients.push(client);
	const localId = `${RUN_ID}-wf-c4`;
	const { remoteId, stepKey } = await linkRemote(client, "C4-copilot", localId);
	const wait = copilotWait();
	await ingest([
		ev("workflow.created", localId, { name: qa("C4-copilot") }, -40),
		ev("workflow.status_changed", localId, { from: null, to: "quota_wait" }, -35),
		ev("workflow.quota_wait", localId, wait, -30),
	]);
	const shown = await waitFor(async () => (await remoteDetail(remoteId))?.remote_workflow?.quotaWait ?? null, WAIT_BUDGET_MS);
	expect(shown, "the copilot wait does not show on the remote workflow");
	state.c4 = { client, localId, remoteId, stepKey, wait };

	await check("C4.1", async () => {
		const sent = await server("POST", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}/commands`, { type: RECHECK, payload: { step_keys: [stepKey] } });
		expect(sent.status === 201 && sent.json?.command?.status === "pending", `recheck: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
		expectDeep(sent.json.command.payload, { step_keys: [stepKey] }, "the queued recheck's payload (the resume shape)");
		const commandId = sent.json.command.id;
		const claimed = await claimUntil(client, (c) => c.id === commandId);
		expect(claimed, "the fixture hub was not sent the recheck");
		// The usage is still over: the hub answers resumed false with the wait, and launches nothing.
		const still = { ...wait, checks: 2, last_check_at: iso(-5), next_check_at: iso(600) };
		await ackCommand(client, commandId, { status: "applied", result: { resumed: false, quota_wait: still } });
		const acked = await waitFor(async () => {
			const cmd = (await remoteDetail(remoteId))?.recent_commands?.find((c) => c.id === commandId);
			return cmd?.status === "acked" ? cmd : null;
		}, WAIT_BUDGET_MS);
		expect(acked, "the recheck was not acked on the server");
		expect(acked.result?.resumed === false, `resumed is ${JSON.stringify(acked.result?.resumed)}`);
		expect(acked.result?.quota_wait?.reason === wait.reason, `the answer's reason is ${acked.result?.quota_wait?.reason}`);
		expect(acked.result?.quota_wait?.checks === 2, `the answer's checks are ${acked.result?.quota_wait?.checks}`);
		expect(acked.error === null, `the ack carried an error: ${JSON.stringify(acked.error)}`);
		const detail = await remoteDetail(remoteId);
		const runs = [...(detail?.pending_commands ?? []), ...(detail?.recent_commands ?? [])].filter((c) => RUN_TYPES.has(c.type));
		expect(runs.length === 0, `a run command was queued for the remote: ${runs.map((c) => c.type).join(", ")}`);
		const count = await launches(localId);
		results.measures.launches.C4WhileOver = count;
		expect(count === 0, `${count} launch(es) of the step while the usage is over`);
		expect(detail?.remote_workflow?.quotaWait?.runner === "copilot", "the copilot wait is no longer shown");
		assertNoSecret("the recheck answers", detail);
		return "queued with step_keys; acked resumed false with the copilot wait (checks 2); no run command queued; 0 launches";
	});

	await check("C4.2", async () => {
		const sent = await server("POST", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}/commands`, { type: RECHECK, payload: { step_keys: [stepKey] } });
		expect(sent.status === 201, `recheck after renewal: HTTP ${sent.status} ${JSON.stringify(sent.json)}`);
		const commandId = sent.json.command.id;
		const claimed = await claimUntil(client, (c) => c.id === commandId);
		expect(claimed, "the fixture hub was not sent the recheck after renewal");
		// The renewal, as the hub reports it: the wait clears, the step launches once and completes. Then the ack.
		await ingest([
			ev("workflow.quota_wait", localId, { ...wait, state: "cleared", outcome: "resumed" }, -4),
			ev("workflow.status_changed", localId, { from: "quota_wait", to: "running" }, -3),
			ev("step.started", localId, { phase: "exec", step_id: stepKey, order_index: 0 }, -2),
			ev("workflow.status_changed", localId, { from: "running", to: "completed" }, -1),
		]);
		await ackCommand(client, commandId, { status: "applied", result: { resumed: true, quota_wait: null } });
		const acked = await waitFor(async () => {
			const cmd = (await remoteDetail(remoteId))?.recent_commands?.find((c) => c.id === commandId);
			return cmd?.status === "acked" ? cmd : null;
		}, WAIT_BUDGET_MS);
		expect(acked, "the renewed recheck was not acked on the server");
		expect(acked.result?.resumed === true, `resumed is ${JSON.stringify(acked.result?.resumed)}`);
		const count = await launches(localId);
		results.measures.launches.C4AfterRenewal = count;
		expect(count === 1, `the step was launched ${count} time(s) after the renewal, expected exactly 1`);
		const detail = await remoteDetail(remoteId);
		expect(detail?.remote_workflow?.quotaWait === null, `the server still shows a wait: ${JSON.stringify(detail?.remote_workflow?.quotaWait)}`);
		const local = await serverWorkflow(localId);
		expect(local?.status === "completed", `the workflow reads ${local?.status} on the server`);
		return "resumed true; the copilot wait cleared; exactly 1 launch; completed";
	});
}

async function caseC5() {
	const WF = qa("WF-C5-invalid");
	const WF_FAILED = qa("WF-C5-failed");
	const TARGET = qa("T-C5");
	const M_WAIT = `${RUN_ID}-m5-wait`;
	const M_FAILED = `${RUN_ID}-m5-failed`;
	const wait = copilotWait({
		reason: "invalid_reset",
		blocking_windows: [{ kind: "premium_requests", scope: "account", used_percent: 96, resets_at: null }],
		next_check_at: iso(600),
		last_check_at: iso(-60),
		checks: 1,
	});
	await ingest([
		ev("workflow.created", WF, { name: qa("C5-invalid") }, -40),
		ev("workflow.status_changed", WF, { from: null, to: "quota_wait" }, -35),
		ev("workflow.quota_wait", WF, wait, -30),
		ev("workflow.created", WF_FAILED, { name: qa("C5-failed") }, -40),
		ev("workflow.status_changed", WF_FAILED, { from: "running", to: "failed" }, -30),
	]);
	await ingest([
		{
			id: `${RUN_ID}-target-c5`,
			kind: "target.snapshot",
			created_at: iso(-20),
			data: {
				target_id: TARGET,
				name: qa("T-C5"),
				status: "active",
				planner_paused: false,
				goal: "QA goal",
				done_criteria: "QA done",
				planner_workflow_id: null,
				release_tag_pattern: "qa-v0.N.0",
				updated_at: iso(),
				milestones: [
					{ milestone_id: M_WAIT, position: 1, title: "QA-M1 waiting for quota", status: "failed", created_by: "operator", workflow_ids: [WF] },
					{ milestone_id: M_FAILED, position: 2, title: "QA-M2 failed", status: "failed", created_by: "operator", workflow_ids: [WF_FAILED] },
				],
			},
		},
	]);


	await check("C5.1", async () => {
		const row = await waitFor(async () => {
			const w = await serverWorkflow(WF);
			return w?.status === "quota_wait" && w.quotaWait ? w : null;
		}, 30_000);
		expect(row, "the invalid_reset wait is not shown as waiting");
		const q = row.quotaWait;
		expectDeep(q, viewOf(wait), "quotaWait against the wait the hub sent");
		expect(q.reason === "invalid_reset", `reason is ${q.reason}`);
		expectDeep(q.blockingWindows, [{ kind: "premium_requests", scope: "account", usedPercent: 96, resetsAt: null }], "the window (kind as sent, no reset time)");
		expect(!q.blockingWindows.some((w) => w.kind === "five_hour" || w.kind === "weekly"), "a Copilot window is shown as five-hour or weekly");
		const bounded = Date.parse(q.nextCheckAt) - Date.parse(q.lastCheckAt);
		expect(bounded > 0 && bounded <= 15 * 60_000, `the next check is ${bounded} ms after the last one (must be 0 to 15 minutes)`);
		return `waiting; reason invalid_reset; premium_requests with no reset time; next check ${bounded / 60_000} min after the last`;
	});

	await check("C5.2", async () => {
		const detail = await waitFor(async () => {
			const res = await server("GET", `/api/targets/${encodeURIComponent(TARGET)}`);
			return res.status === 200 ? res.json : null;
		}, 30_000);
		expect(detail, "the QA Target is not on the server");
		const milestones = detail.target?.milestones ?? [];
		const waiting = milestones.find((m) => m.milestoneId === M_WAIT);
		const failed = milestones.find((m) => m.milestoneId === M_FAILED);
		expect(waiting, "the waiting milestone is missing");
		expect(failed, "the failed milestone is missing");
		expect(waiting.status === "running", `the milestone with a waiting workflow reads ${waiting.status}, not running`);
		expect(failed.status === "failed", `the milestone with a failed workflow reads ${failed.status}, not failed`);
		return "the waiting milestone reads running; the failed one stays failed";
	});
}

// --- Runner ----------------------------------------------------------------------------

async function check(id, fn) {
	const rec = outcomeOf(id);
	try {
		const detail = await fn();
		rec.ok = true;
		rec.detail = detail ?? "";
		say(`PASS ${id} ${rec.title}`);
	} catch (err) {
		rec.ok = false;
		rec.detail = err instanceof CaseFailure ? err.message : `error: ${err?.message ?? String(err)}`;
		say(`FAIL ${id} ${rec.title}: ${rec.detail}`);
	}
	writeResults();
}

async function runCase(name, fn) {
	try {
		await fn();
	} catch (err) {
		const note = `case ${name} stopped: ${err?.message ?? String(err)}`;
		results.notes.push(note);
		say(`NOTE ${note}`);
	}
	writeResults();
}

async function main() {
	try {
		await signIn();
		say(`signed in to ${SERVER} as ${ADMIN_EMAIL}`);
		await probeHub();
		say(`the throwaway hub answers at ${HUB}`);
		try {
			results.cleanup.before = await cleanup("before");
		} catch (err) {
			results.notes.push(`cleanup before the run stopped: ${err?.message ?? String(err)}`);
			say(`NOTE cleanup before the run stopped: ${err?.message ?? String(err)}`);
		}
		await runCase("C1", caseC1);
		await runCase("C4", caseC4);
		await runCase("C5", caseC5);
	} catch (err) {
		results.notes.push(`run stopped: ${err?.message ?? String(err)}`);
		say(`NOTE run stopped: ${err?.message ?? String(err)}`);
	} finally {
		try {
			results.cleanup.after = await cleanup("after");
		} catch (err) {
			results.notes.push(`cleanup stopped: ${err?.message ?? String(err)}`);
			say(`NOTE cleanup stopped: ${err?.message ?? String(err)}`);
		}
		results.notes.push("the fixture events (ingest) and the fixture sync clients stay in the throwaway database: the server has no delete route for them");
	}
	const passed = results.checks.filter((c) => c.ok === true).length;
	const failed = results.checks.length - passed;
	results.summary = { planned: results.checks.length, passed, failed };
	results.finishedAt = new Date().toISOString();
	writeResults();
	say(`QA SUMMARY planned=${results.checks.length} passed=${passed} failed=${failed}`);
	process.exitCode = failed === 0 ? 0 : 1;
}

await main();
