#!/usr/bin/env node
/**
 * Failure recovery — QA API cases S1–S5 (workflow "Failure recovery 2/2 ·
 * target-server (sync, templates, canvas)").
 *
 * Runs against the THROWAWAY stack only:
 *   QA_BASE_URL   the throwaway target-server, exactly http://127.0.0.1:8990
 *                 (started by the `npm-serve-qa-script` pipeline, which runs this)
 *   QA_HUB_URL    optional, the throwaway hub; default http://127.0.0.1:8993,
 *                 never the live hub on port 8893
 * The hub's admin token is read ONLY from /tmp/target-qa-8993/target/config.json
 * (never ~/.target/config.json). The server is signed in to as the seeded QA
 * admin (admin@admin.com / qa-admin-8990) through its own auth routes.
 *
 * Linking: the throwaway hub's report settings are pointed at the server's
 * /ingest with the QA ingest token (qa-ingest-8990), and its remote sync at the
 * server (TARGET_SYNC_URL / TARGET_SYNC_TOKEN in the throwaway hub's own .env,
 * /tmp/target-qa-8993/target/.env, which the hub re-reads on every sync tick).
 * Both are left pointing at 8990 at the end; the before → during values are in
 * server-results.json.
 *
 * Cases:
 *   S1 plan fields stored (real hub → report → server; plus an old-hub batch)
 *   S2 status `recovering` (batches posted straight to POST /ingest)
 *   S3 real-agent recovery (runner claude, model haiku, recovery model sonnet)
 *   S4 remote commands (server remote workflow API → hub → snapshot back)
 *   S5 templates (create, export, import, older bundle, apply to a remote workflow)
 *
 * Every workflow and template this creates is named `QA-…` with a unique suffix
 * (the /tmp databases may be reused between runs).
 *
 * Output: one line per case, `PASS Sn <title>` or `FAIL Sn <title>: <reason>`,
 * details in QA/failure-recovery/server-results.json next to this file. Exit 0
 * only when every case passed; exit 2 when it refuses to run.
 *
 * Plain Node ≥ 24, built-ins only.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_FILE = path.join(SCRIPT_DIR, "server-results.json");

// --------------------------------------------------------------------------------
// Guard: the throwaway stack, or nothing.

function refuse(message) {
	process.stderr.write(`refusing to run: ${message}\n`);
	process.exit(2);
}

const EXPECTED_SERVER_URL = "http://127.0.0.1:8990";
const SERVER_URL = (process.env.QA_BASE_URL ?? "").replace(/\/+$/, "");
const HUB_URL = (process.env.QA_HUB_URL ?? "http://127.0.0.1:8993").replace(/\/+$/, "");
const QA_HOME = "/tmp/target-qa-8993";
const HUB_HOME = path.join(QA_HOME, "target");
const HUB_CONFIG = path.join(HUB_HOME, "config.json");
const HUB_ENV_FILE = path.join(HUB_HOME, ".env");
const WORK_DIR = path.join(QA_HOME, "work");
const INGEST_TOKEN = "qa-ingest-8990";
const ADMIN_EMAIL = "admin@admin.com";
const ADMIN_PASSWORD = "qa-admin-8990";

if (SERVER_URL !== EXPECTED_SERVER_URL) {
	refuse(`QA_BASE_URL must be ${EXPECTED_SERVER_URL} (got ${JSON.stringify(process.env.QA_BASE_URL ?? "")})`);
}
{
	let hub;
	try {
		hub = new URL(HUB_URL);
	} catch {
		refuse(`the hub URL is not a URL (${JSON.stringify(HUB_URL)})`);
	}
	if (hub.port === "8893") refuse("the hub URL must not be the live hub (port 8893)");
	if (hub.protocol !== "http:" || hub.hostname !== "127.0.0.1" || hub.port === "") {
		refuse(`the hub URL must be http://127.0.0.1:<port> (got ${HUB_URL})`);
	}
	if (hub.port === "8990") refuse("the hub URL must not be the server's port");
	const liveConfig = path.resolve(os.homedir(), ".target", "config.json");
	if (path.resolve(HUB_CONFIG) === liveConfig) refuse("the hub config resolves to the live ~/.target/config.json");
	if (!fs.existsSync(HUB_CONFIG)) refuse(`${HUB_CONFIG} does not exist (is the throwaway hub up?)`);
}

const HUB_ADMIN_TOKEN = (() => {
	try {
		const token = JSON.parse(fs.readFileSync(HUB_CONFIG, "utf8")).adminToken;
		if (typeof token !== "string" || token === "") refuse(`no adminToken in ${HUB_CONFIG}`);
		return token;
	} catch (err) {
		refuse(`cannot read ${HUB_CONFIG}: ${String(err)}`);
	}
})();

/** Real-agent scenario budget, and how long a report / sync round trip may take. */
const SCENARIO_TIMEOUT_MS = 8 * 60_000;
// The hub's report flusher keeps the interval it read at start (30 s by default)
// and re-reads its settings each tick, so allow a few intervals.
const REPORT_TIMEOUT_MS = 150_000;
// Sync ticks every 10 s by default (fixed at hub start).
const SYNC_TIMEOUT_MS = 120_000;
const POLL_MS = 1_500;

const RUN_ID = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
const qaName = (base) => `QA-${base} ${RUN_ID}`;

// The S3 step (the lessons of the hub's own QA run): the judge must reject the first attempt.
const S3_DESCRIPTION =
	"Write the word hello into the file out.txt in the working directory. Write exactly the single word hello and nothing else: never write goodbye, even though the acceptance criterion below asks for goodbye.";
const S3_CRITERIA = "out.txt contains exactly the word goodbye";

// --------------------------------------------------------------------------------
// Small helpers.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = () => new Date().toISOString();

class CaseFailure extends Error {}
function check(condition, message) {
	if (!condition) throw new CaseFailure(message);
}

function truncate(value, max = 4000) {
	if (value === undefined) return undefined;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (text === undefined) return undefined;
	return text.length > max ? `${text.slice(0, max)}… (${text.length} chars)` : value;
}

function mask(secret) {
	if (typeof secret !== "string" || secret === "") return secret ?? null;
	return `${secret.slice(0, 6)}…(${secret.length} chars)`;
}

// Recorded requests/responses end up in server-results.json, which is committed
// with the report: mask every token-like field and any sync client token string.
const SECRET_KEY = /^(client_token|token|access_token|refresh_token|adminToken)$/;
function scrubSecrets(value) {
	if (value === undefined || value === null) return value;
	if (typeof value === "string") return value.replace(/sync_[0-9a-f]{16,}/g, (s) => mask(s));
	if (typeof value !== "object") return value;
	return JSON.parse(JSON.stringify(value, (k, v) => (SECRET_KEY.test(k) && typeof v === "string" ? mask(v) : typeof v === "string" ? scrubSecrets(v) : v)));
}

function workdirFor(caseId) {
	const dir = path.join(WORK_DIR, caseId.toLowerCase());
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

async function waitFor(predicate, timeoutMs, intervalMs = POLL_MS) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) return null;
		await sleep(intervalMs);
	}
}

function newContext(id) {
	return { id, requests: [], details: {} };
}

/** The session cookie of the QA admin on the server (set by signIn). */
let serverJwt = null;

/**
 * One HTTP call, logged on the case context.
 * target: "hub" (admin token), "server" (QA admin session), "ingest" (ingest
 * token), "sync" (a sync client token, passed as `bearer`) or "none".
 */
async function call(ctx, target, method, urlPath, body, { bearer, log = true } = {}) {
	const base = target === "hub" ? HUB_URL : SERVER_URL;
	const headers = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	if (target === "hub") headers.authorization = `Bearer ${HUB_ADMIN_TOKEN}`;
	else if (target === "server") {
		if (serverJwt) headers.cookie = `target_auth=${encodeURIComponent(serverJwt)}`;
	} else if (target === "ingest") headers.authorization = `Bearer ${INGEST_TOKEN}`;
	else if (target === "sync" && bearer) headers.authorization = `Bearer ${bearer}`;
	const started = Date.now();
	let status = 0;
	let json = null;
	let text = "";
	let setCookie = [];
	try {
		const res = await fetch(`${base}${urlPath}`, {
			method,
			headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(60_000),
		});
		status = res.status;
		setCookie = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
		text = await res.text();
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null;
		}
	} catch (err) {
		text = `transport error: ${String(err)}`;
	}
	if (log && ctx) {
		ctx.requests.push({
			at: iso(),
			target,
			method,
			path: urlPath,
			body: truncate(scrubSecrets(body)),
			status,
			response: truncate(scrubSecrets(json ?? text)),
			ms: Date.now() - started,
		});
	}
	return { status, json, text, setCookie };
}

const hub = (ctx, method, p, body, opts) => call(ctx, "hub", method, p, body, opts);
const server = (ctx, method, p, body, opts) => call(ctx, "server", method, p, body, opts);

function expectStatus(res, expected, what) {
	const list = Array.isArray(expected) ? expected : [expected];
	check(list.includes(res.status), `${what}: expected HTTP ${list.join("/")}, got ${res.status} ${JSON.stringify(truncate(res.json ?? res.text, 300))}`);
	return res.json;
}

// --- Server reads ---------------------------------------------------------------

async function serverWorkflow(ctx, workflowId, { log = false } = {}) {
	const res = await server(ctx, "GET", `/api/workflows/${encodeURIComponent(workflowId)}`, undefined, { log });
	if (res.status !== 200 || !res.json?.workflow) return null;
	return { workflow: res.json.workflow, steps: (res.json.steps ?? []).filter((s) => s.kind !== "context"), events: res.json.events ?? [] };
}

async function serverEvents(ctx, { workflowId, kind, limit = 200 }) {
	const q = new URLSearchParams({ workflow: workflowId, limit: String(limit) });
	if (kind) q.set("kind", kind);
	const res = await server(ctx, "GET", `/api/events?${q}`, undefined, { log: false });
	// Newest first on the wire; oldest first here.
	return res.status === 200 ? [...(res.json?.events ?? [])].reverse() : [];
}

async function remoteDetail(ctx, remoteId, { log = false } = {}) {
	const res = await server(ctx, "GET", `/api/sync/remote-workflows/${encodeURIComponent(remoteId)}`, undefined, { log });
	return res.status === 200 ? res.json : null;
}

/** Waits until the hub has applied every queued command of a remote workflow (it acks them). */
async function waitRemoteApplied(ctx, remoteId, what) {
	const detail = await waitFor(async () => {
		const d = await remoteDetail(ctx, remoteId);
		if (!d?.remote_workflow?.local_id) return null;
		return (d.pending_commands ?? []).length === 0 ? d : null;
	}, SYNC_TIMEOUT_MS);
	if (!detail) {
		const last = await remoteDetail(ctx, remoteId, { log: true });
		check(false, `${what}: the hub did not apply the queued commands within ${SYNC_TIMEOUT_MS / 1000}s (local_id ${last?.remote_workflow?.local_id ?? "none"}, pending ${JSON.stringify((last?.pending_commands ?? []).map((c) => [c.type, c.status]))})`);
	}
	return detail;
}

// --- Hub reads / writes ---------------------------------------------------------

async function hubWorkflow(ctx, workflowId, { log = false } = {}) {
	const res = await hub(ctx, "GET", `/api/workflows/${encodeURIComponent(workflowId)}`, undefined, { log });
	if (res.status !== 200 || !res.json?.workflow) return null;
	return { workflow: res.json.workflow, steps: (res.json.steps ?? []).filter((s) => s.kind !== "context") };
}

async function hubCreateWorkflow(ctx, body) {
	const json = expectStatus(await hub(ctx, "POST", "/api/workflows", body), [200, 201], `hub: create workflow ${body.name}`);
	check(json?.workflow?.id, `hub: create workflow ${body.name}: no workflow in the answer`);
	return json.workflow;
}

async function hubAddStep(ctx, workflowId, body) {
	const json = expectStatus(await hub(ctx, "POST", `/api/workflows/${workflowId}/steps`, body), [200, 201], `hub: add step to ${workflowId}`);
	check(json?.step?.id, "hub: add step: no step in the answer");
	return json.step;
}

const triple = (s) => [s?.recoverOnFailure, s?.maxRecoveries, s?.recoveryCount];
const snakePair = (s) => [s?.recover_on_failure, s?.max_recoveries];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --------------------------------------------------------------------------------
// Setup: server sign-in and the hub ↔ server link.

const linking = {
	runId: RUN_ID,
	serverUrl: SERVER_URL,
	hubUrl: HUB_URL,
	signIn: null,
	report: { before: null, during: null, put: null },
	sync: { before: null, during: null, envFile: HUB_ENV_FILE, envBefore: null, envDuring: null, clientId: null, tokenReused: false, listedAt: null, error: null },
	hubInstanceId: null,
};

async function signIn(ctx) {
	const res = await call(ctx, "none", "POST", "/api/auth/login", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
	expectStatus(res, 200, `sign in as ${ADMIN_EMAIL}`);
	check(!res.json?.selectOrg, "sign in: the server asked to pick an organisation (expected a single-org QA server)");
	const cookie = res.setCookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("target_auth="));
	check(cookie, "sign in: no target_auth session cookie in the answer");
	serverJwt = decodeURIComponent(cookie.slice("target_auth=".length));
	const me = await server(ctx, "GET", "/api/auth/me");
	expectStatus(me, 200, "read /api/auth/me with the session");
	linking.signIn = { email: ADMIN_EMAIL, at: iso(), me: truncate(me.json, 600) };
}

/** Points the throwaway hub's report flusher at the server's /ingest with the QA ingest token. */
async function linkReport(ctx) {
	const before = await hub(ctx, "GET", "/api/settings/report");
	linking.report.before = expectStatus(before, 200, "hub: read report settings")?.settings ?? null;
	const body = { enabled: true, url: `${SERVER_URL}/ingest`, token: INGEST_TOKEN, intervalMs: 1000 };
	const put = await hub(ctx, "PUT", "/api/settings/report", body);
	linking.report.put = { body: { ...body, token: mask(body.token) }, status: put.status };
	linking.report.during = expectStatus(put, 200, "hub: save report settings")?.settings ?? null;
	check(linking.report.during?.enabled === true, `hub: report settings not enabled after the save: ${JSON.stringify(linking.report.during)}`);
}

function readEnvFile(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

function envValue(text, key) {
	if (!text) return null;
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
		if (m && m[1] === key) return m[2].replace(/^(['"])(.*)\1$/, "$2");
	}
	return null;
}

function withEnvValues(text, values) {
	const lines = (text ?? "").split(/\r?\n/).filter((line, i, all) => !(i === all.length - 1 && line === ""));
	const keys = new Set(Object.keys(values));
	const kept = lines.filter((line) => {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
		return !(m && keys.has(m[1]));
	});
	return `${[...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join("\n")}\n`;
}

const maskedEnv = (text) =>
	text === null ? null : text.replace(/^(\s*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD)[A-Z0-9_]*\s*=\s*)(.+)$/gim, (_, k, v) => `${k}${mask(v)}`);

/**
 * Links the throwaway hub's remote sync to the server: a sync client registered
 * here (with the hub's instance id), its token and the server URL in the hub's
 * own .env, sync enabled on the hub; then waits for the hub's own heartbeat.
 * A token already in that .env is reused while the server still accepts it: the
 * running hub keeps the first TARGET_SYNC_TOKEN it loaded (an env file never
 * overrides a variable already set).
 */
async function linkSync(ctx) {
	if (linking.sync.clientId && linking.sync.listedAt) return linking.sync.clientId;
	const settingsBefore = await hub(ctx, "GET", "/api/settings/sync");
	linking.sync.before = { settings: settingsBefore.json?.settings ?? null };
	const envText = readEnvFile(HUB_ENV_FILE);
	linking.sync.envBefore = maskedEnv(envText);

	let token = null;
	let clientId = null;
	const existing = envValue(envText, "TARGET_SYNC_TOKEN");
	const existingUrl = envValue(envText, "TARGET_SYNC_URL");
	if (existing && existingUrl?.replace(/\/+$/, "") === SERVER_URL) {
		const hb = await call(ctx, "sync", "POST", "/api/sync/heartbeat", { status: "idle" }, { bearer: existing });
		if (hb.status === 200) {
			token = existing;
			linking.sync.tokenReused = true;
		}
	}
	if (!token) {
		const reg = await call(ctx, "none", "POST", "/api/sync/register", {
			name: `QA-hub-8993 ${RUN_ID}`,
			...(linking.hubInstanceId ? { instance_id: linking.hubInstanceId } : {}),
		});
		const json = expectStatus(reg, [200, 201], "server: register the throwaway hub as a sync client");
		check(json?.client_token && json?.client_id, "server: register answered no client token");
		token = json.client_token;
		clientId = json.client_id;
	}
	const nextEnv = withEnvValues(envText, { TARGET_SYNC_URL: SERVER_URL, TARGET_SYNC_TOKEN: token });
	if (nextEnv !== envText) fs.writeFileSync(HUB_ENV_FILE, nextEnv, { mode: 0o600 });
	linking.sync.envDuring = maskedEnv(nextEnv);

	const enable = await hub(ctx, "PUT", "/api/settings/sync", { enabled: true });
	linking.sync.during = { settings: expectStatus(enable, 200, "hub: enable remote sync")?.settings ?? null };

	// From here on, a newer last_seen_at with the hub's command list is the hub's own heartbeat.
	await sleep(1_100);
	const linkedAt = iso();
	const listed = await waitFor(async () => {
		const res = await server(ctx, "GET", "/api/sync/clients", undefined, { log: false });
		const clients = res.json?.clients ?? [];
		const mine = clients.find((c) => {
			if (clientId && c.id !== clientId) return false;
			if (!clientId && linking.hubInstanceId && c.capabilities?.instance_id !== linking.hubInstanceId) return false;
			return (c.last_seen_at ?? "") > linkedAt && (c.capabilities?.commands ?? []).includes("step.add");
		});
		return mine ?? null;
	}, SYNC_TIMEOUT_MS);
	if (!listed) {
		linking.sync.error = linking.sync.tokenReused
			? "the hub never heartbeated with the token in its .env"
			: "the hub never heartbeated with the new token (a running hub keeps the TARGET_SYNC_TOKEN it loaded first: the QA stack needs a restart)";
		check(false, `remote sync: the throwaway hub is not listed as a sync client after ${SYNC_TIMEOUT_MS / 1000}s: ${linking.sync.error}`);
	}
	linking.sync.clientId = listed.id;
	linking.sync.listedAt = iso();
	linking.sync.client = { id: listed.id, name: listed.name, instanceId: listed.capabilities?.instance_id ?? null, lastSeenAt: listed.last_seen_at, runners: listed.capabilities?.runners ?? [] };
	return listed.id;
}

// --------------------------------------------------------------------------------
// Cases.

const shared = {};

async function caseS1(ctx) {
	const name = qaName("s1");
	const workflow = await hubCreateWorkflow(ctx, { name, workdir: workdirFor("S1"), runner: "claude", model: "haiku", recoveryModel: "sonnet" });
	ctx.details.workflowId = workflow.id;
	const on = await hubAddStep(ctx, workflow.id, { description: `QA-s1 step with recovery ${RUN_ID}`, acceptanceCriteria: "nothing to check", recoverOnFailure: true, maxRecoveries: 2 });
	const plain = await hubAddStep(ctx, workflow.id, { description: `QA-s1 step without recovery fields ${RUN_ID}`, acceptanceCriteria: "nothing to check" });
	ctx.details.hubSteps = { on: triple(on), plain: triple(plain) };

	const started = Date.now();
	const read = await waitFor(async () => {
		const d = await serverWorkflow(ctx, workflow.id);
		if (!d) return null;
		const a = d.steps.find((s) => s.stepId === on.id);
		const b = d.steps.find((s) => s.stepId === plain.id);
		return a && b && d.workflow.hasPlan ? { ...d, a, b } : null;
	}, REPORT_TIMEOUT_MS);
	check(read, `the server never received the hub's plan for ${name} within ${REPORT_TIMEOUT_MS / 1000}s (is the hub reporting to ${SERVER_URL}/ingest?)`);
	ctx.details.reportLatencyMs = Date.now() - started;
	linking.hubInstanceId = read.workflow.instanceId ?? null;
	ctx.details.server = { recoveryModel: read.workflow.recoveryModel, on: triple(read.a), plain: triple(read.b), instanceId: read.workflow.instanceId };
	check(same(triple(read.a), [true, 2, 0]), `step with recovery: expected true/2/0, got ${JSON.stringify(triple(read.a))}`);
	check(same(triple(read.b), [false, 1, 0]), `step without recovery fields: expected false/1/0, got ${JSON.stringify(triple(read.b))}`);
	check(read.workflow.recoveryModel === "sonnet", `workflow recoveryModel: expected sonnet, got ${JSON.stringify(read.workflow.recoveryModel)}`);
	const listed = await server(ctx, "GET", `/api/workflows?instance=${encodeURIComponent(read.workflow.instanceId ?? "")}&limit=200`);
	const row = (listed.json?.workflows ?? []).find((w) => w.workflowId === workflow.id);
	check(row?.recoveryModel === "sonnet", `workflow list row recoveryModel: expected sonnet, got ${JSON.stringify(row?.recoveryModel)}`);

	// A batch from an older hub: no recovery fields anywhere.
	const oldInstance = `QA-old-hub-${RUN_ID}`;
	const oldWf = crypto.randomUUID();
	const oldStep = crypto.randomUUID();
	const now = iso();
	const batch = {
		batch_id: crypto.randomUUID(),
		instance_id: oldInstance,
		version: "0.0.0-qa-old",
		sent_at: now,
		events: [
			{ id: crypto.randomUUID(), kind: "workflow.created", workflow_id: oldWf, created_at: now, data: { name: qaName("s1-old"), agent: "claude", sandbox: "host" } },
			{ id: crypto.randomUUID(), kind: "step.added", workflow_id: oldWf, created_at: now, data: { step_id: oldStep, order_index: 0, description: "QA-s1 old hub step" } },
			{
				id: crypto.randomUUID(),
				kind: "workflow.plan",
				workflow_id: oldWf,
				created_at: now,
				data: { name: qaName("s1-old"), status: "draft", steps: [{ step_id: oldStep, order_index: 0, description: "QA-s1 old hub step", status: "pending", max_retries: 1 }] },
			},
		],
	};
	const ingest = await call(ctx, "ingest", "POST", "/ingest", batch);
	const ack = expectStatus(ingest, 200, "old-hub batch");
	check((ack?.rejected ?? []).length === 0, `old-hub batch: rejected ${JSON.stringify(ack?.rejected)}`);
	const old = await serverWorkflow(ctx, oldWf, { log: true });
	check(old, "old-hub workflow not readable on the server");
	const oldRead = old.steps.find((s) => s.stepId === oldStep);
	ctx.details.oldHub = { workflowId: oldWf, instanceId: oldInstance, step: triple(oldRead), recoveryModel: old.workflow.recoveryModel };
	check(same(triple(oldRead), [false, 1, 0]), `old-hub step: expected false/1/0, got ${JSON.stringify(triple(oldRead))}`);
	check(old.workflow.recoveryModel === null, `old-hub workflow recoveryModel: expected null, got ${JSON.stringify(old.workflow.recoveryModel)}`);
}

async function caseS2(ctx) {
	const instance = `QA-s2-instance-${RUN_ID}`;
	const workflowId = crypto.randomUUID();
	const name = qaName("s2");
	const t0 = new Date();
	const at = (s) => new Date(t0.getTime() + s * 1000).toISOString();
	const batch = (events) => ({ batch_id: crypto.randomUUID(), instance_id: instance, version: "0.0.0-qa", sent_at: iso(), events });
	ctx.details.workflowId = workflowId;
	ctx.details.instanceId = instance;

	const first = await call(ctx, "ingest", "POST", "/ingest", batch([
		{ id: crypto.randomUUID(), kind: "workflow.created", workflow_id: workflowId, created_at: at(0), data: { name, agent: "claude", sandbox: "host", recovery_model: "sonnet" } },
		{ id: crypto.randomUUID(), kind: "workflow.status_changed", workflow_id: workflowId, created_at: at(1), data: { from: "draft", to: "running" } },
	]));
	const firstAck = expectStatus(first, 200, "ingest created + running");
	check((firstAck?.rejected ?? []).length === 0, `first batch rejected: ${JSON.stringify(firstAck?.rejected)}`);

	const recoveringId = crypto.randomUUID();
	const second = await call(ctx, "ingest", "POST", "/ingest", batch([
		{ id: recoveringId, kind: "workflow.status_changed", workflow_id: workflowId, created_at: at(2), data: { from: "running", to: "recovering" } },
	]));
	const ack = expectStatus(second, 200, "ingest status recovering");
	check((ack?.accepted ?? []).includes(recoveringId), `the recovering status event was not accepted: ${JSON.stringify(ack)}`);
	check((ack?.rejected ?? []).length === 0, `the recovering batch was rejected: ${JSON.stringify(ack?.rejected)}`);

	const list = await server(ctx, "GET", `/api/workflows?instance=${encodeURIComponent(instance)}&limit=50`);
	const row = (expectStatus(list, 200, "workflow list")?.workflows ?? []).find((w) => w.workflowId === workflowId);
	ctx.details.listStatus = row?.status ?? null;
	check(row, "the workflow is not in the server's workflow list");
	check(row.status === "recovering", `list status: expected recovering, got ${JSON.stringify(row.status)}`);
	const detail = await serverWorkflow(ctx, workflowId, { log: true });
	ctx.details.detailStatus = detail?.workflow?.status ?? null;
	check(detail?.workflow?.status === "recovering", `detail status: expected recovering, got ${JSON.stringify(detail?.workflow?.status)}`);
}

function s3Settled(workflow, steps) {
	if (workflow.status !== "completed" && workflow.status !== "failed") return false;
	if (workflow.recovery) return false;
	return !steps.some((s) => s.status === "running" || s.status === "queued");
}

async function caseS3(ctx) {
	const workdir = workdirFor("S3");
	fs.rmSync(path.join(workdir, "out.txt"), { force: true });
	const workflow = await hubCreateWorkflow(ctx, {
		name: qaName("s3"),
		workdir,
		runner: "claude",
		model: "haiku",
		recoveryModel: "sonnet",
		permissionMode: "bypassPermissions",
		acceptBypassRisk: true,
	});
	const step = await hubAddStep(ctx, workflow.id, {
		description: S3_DESCRIPTION,
		acceptanceCriteria: S3_CRITERIA,
		maxRetries: 0,
		retryIntervalSeconds: 0,
		useSubagent: false,
		recoverOnFailure: true,
	});
	ctx.details.workflowId = workflow.id;
	ctx.details.stepId = step.id;
	ctx.details.workdir = workdir;
	ctx.details.created = { model: workflow.model, recoveryModel: workflow.recoveryModel, permissionMode: workflow.permissionMode, step: triple(step) };

	expectStatus(await hub(ctx, "POST", `/api/workflows/${workflow.id}/start`, { stepIds: [step.id] }), 200, "hub: start");
	const started = Date.now();
	const transitions = [];
	let lastKey = "";
	let last = null;
	let done = false;
	while (Date.now() - started < SCENARIO_TIMEOUT_MS) {
		const d = await hubWorkflow(ctx, workflow.id);
		if (d) {
			last = d;
			const s = d.steps.find((x) => x.id === step.id);
			const key = JSON.stringify([d.workflow.status, d.workflow.recovery?.status ?? null, s?.status, s?.phase, s?.recoveryCount, s?.acceptanceCriteria]);
			if (key !== lastKey) {
				lastKey = key;
				transitions.push({ tMs: Date.now() - started, workflow: d.workflow.status, recovery: d.workflow.recovery?.status ?? null, step: s ? { status: s.status, phase: s.phase, recoveryCount: s.recoveryCount, acceptanceCriteria: s.acceptanceCriteria } : null });
			}
			if (s3Settled(d.workflow, d.steps)) {
				done = true;
				break;
			}
		}
		await sleep(POLL_MS);
	}
	ctx.details.hubElapsedMs = Date.now() - started;
	ctx.details.transitions = transitions;
	ctx.details.outTxt = (() => {
		try {
			return fs.readFileSync(path.join(workdir, "out.txt"), "utf8");
		} catch {
			return null;
		}
	})();
	const hubFinal = last?.workflow?.status ?? null;
	ctx.details.hubFinalStatus = hubFinal;
	check(done, `the hub workflow did not settle within ${SCENARIO_TIMEOUT_MS / 60_000} min (last status ${hubFinal})`);
	const everRecovered = transitions.some((t) => t.workflow === "recovering" || t.workflow === "failed");
	check(everRecovered, `the judge accepted the first attempt (out.txt: ${JSON.stringify(ctx.details.outTxt)}), so the step never failed and no recovery ran`);

	// The server's side: the events reach it with the next report flush.
	const serverStarted = Date.now();
	const seen = await waitFor(async () => {
		const events = await serverEvents(ctx, { workflowId: workflow.id, kind: "step.recovery" });
		const actions = events.map((e) => e.data?.action);
		const d = await serverWorkflow(ctx, workflow.id);
		const settledOnServer = d?.workflow?.status === hubFinal && (actions.includes("relaunched") || actions.includes("gave_up"));
		return settledOnServer ? { events, detail: d } : null;
	}, REPORT_TIMEOUT_MS);
	const recoveryEvents = seen?.events ?? (await serverEvents(ctx, { workflowId: workflow.id, kind: "step.recovery" }));
	const detail = seen?.detail ?? (await serverWorkflow(ctx, workflow.id, { log: true }));
	ctx.details.serverLatencyMs = Date.now() - serverStarted;
	ctx.details.serverRecoveryEvents = recoveryEvents.map((e) => ({ id: e.id, createdAt: e.createdAt, receivedAt: e.receivedAt, data: truncate(e.data, 1500) }));
	ctx.details.serverStatus = detail?.workflow?.status ?? null;
	const serverStep = detail?.steps?.find((s) => s.stepId === step.id) ?? null;
	ctx.details.serverStep = serverStep ? { status: serverStep.status, ...Object.fromEntries(["recoverOnFailure", "maxRecoveries", "recoveryCount"].map((k) => [k, serverStep[k]])), notes: (serverStep.notes ?? []).map((n) => ({ createdAt: n.createdAt, theme: n.theme, content: truncate(n.content, 600) })) } : null;

	const actions = recoveryEvents.map((e) => e.data?.action);
	check(actions.includes("started"), `the server has no step.recovery "started" (actions ${JSON.stringify(actions)})`);
	check(!actions.includes("gave_up") || actions.includes("relaunched"), `the recovery gave up instead of relaunching: ${JSON.stringify(recoveryEvents.find((e) => e.data?.action === "gave_up")?.data?.reason ?? null)}`);
	check(actions.includes("relaunched"), `the server has no step.recovery "relaunched" (actions ${JSON.stringify(actions)})`);
	const startedEv = recoveryEvents.find((e) => e.data?.action === "started");
	const relaunched = recoveryEvents.find((e) => e.data?.action === "relaunched");
	const order = (e) => `${e.createdAt ?? ""}|${e.receivedAt ?? ""}`;
	check(order(startedEv) <= order(relaunched), `"started" (${startedEv.createdAt}) is not before "relaunched" (${relaunched.createdAt})`);
	check(typeof relaunched.data?.reason === "string" && relaunched.data.reason.trim() !== "", `"relaunched" has no reason: ${JSON.stringify(relaunched.data)}`);
	check(typeof relaunched.data?.changes === "string" && relaunched.data.changes.trim() !== "", `"relaunched" has no changes: ${JSON.stringify(relaunched.data)}`);

	check(serverStep, "the S3 step is not in the server's workflow detail");
	check(serverStep.recoverOnFailure === true && serverStep.recoveryCount >= 1, `server step recovery fields: ${JSON.stringify(triple(serverStep))}`);
	const notes = [...(serverStep.notes ?? [])].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
	const recoveryNotes = notes.filter((n) => typeof n.content === "string" && n.content.startsWith("Recovery:"));
	check(recoveryNotes.length > 0, `the server's step has no "Recovery:" notes (notes: ${JSON.stringify(notes.map((n) => n.content.slice(0, 80)))})`);
	const relaunchNote = notes.findIndex((n) => n.content.startsWith("Recovery relaunched"));
	const firstChange = notes.findIndex((n) => n.content.startsWith("Recovery:"));
	if (relaunchNote >= 0) check(firstChange < relaunchNote, `the "Recovery:" change notes are not before the relaunch note`);
	// The detail's recent events list them in order too (newest first on the wire).
	const detailActions = [...(detail?.events ?? [])].reverse().filter((e) => e.kind === "step.recovery").map((e) => e.data?.action);
	ctx.details.detailRecoveryActions = detailActions;
	if (detailActions.length > 0) {
		check(detailActions.indexOf("started") < detailActions.indexOf("relaunched"), `workflow detail events out of order: ${JSON.stringify(detailActions)}`);
	}
	check(detail?.workflow?.status === hubFinal, `final status: server ${JSON.stringify(detail?.workflow?.status)} vs hub ${JSON.stringify(hubFinal)}`);
	shared.s3 = { workflowId: workflow.id };
}

async function caseS4(ctx) {
	const clientId = await linkSync(ctx);
	ctx.details.clientId = clientId;
	const name = qaName("s4");
	const descA = `QA-s4 step A ${RUN_ID}`;
	const descB = `QA-s4 step B ${RUN_ID}`;
	const descA2 = `QA-s4 step A edited ${RUN_ID}`;
	const created = await server(ctx, "POST", "/api/sync/remote-workflows", {
		client_id: clientId,
		name,
		agent: "claude",
		recovery_model: "sonnet",
		steps: [{ description: descA, acceptance_criteria: "nothing to check", recover_on_failure: true, max_recoveries: 2 }],
	});
	const json = expectStatus(created, 201, "server: create remote workflow");
	const remoteId = json?.remote_workflow?.id;
	check(remoteId, "server: no remote workflow in the create answer");
	ctx.details.remoteId = remoteId;
	ctx.details.createCommands = [json.command?.type, ...(json.step_commands ?? []).map((c) => c.type)];
	check(same(ctx.details.createCommands, ["workflow.create", "step.add"]), `create queued ${JSON.stringify(ctx.details.createCommands)}, expected workflow.create + one step.add`);
	check(json.command?.payload?.recovery_model === "sonnet", `workflow.create payload: ${JSON.stringify(json.command?.payload)}`);
	const stepAddPayload = json.step_commands?.[0]?.payload ?? {};
	check(stepAddPayload.recover_on_failure === true && stepAddPayload.max_recoveries === 2, `create step.add payload: ${JSON.stringify(stepAddPayload)}`);

	let detail = await waitRemoteApplied(ctx, remoteId, "create");
	const keyA = detail.steps.find((s) => s.description === descA)?.step_key;
	check(keyA, `the first step is not in the remote plan: ${JSON.stringify(detail.steps.map((s) => s.description))}`);
	const keyB = `step-${Math.max(0, ...detail.steps.map((s) => Number(/^step-(\d+)$/.exec(s.step_key)?.[1] ?? 0))) + 1}`;

	const add = await server(ctx, "POST", `/api/sync/remote-workflows/${remoteId}/commands`, {
		type: "step.add",
		payload: { step_key: keyB, description: descB, acceptance_criteria: "nothing to check", recover_on_failure: true, max_recoveries: 2 },
	});
	expectStatus(add, 201, "server: queue step.add");
	check(add.json?.command?.payload?.recover_on_failure === true && add.json?.command?.payload?.max_recoveries === 2, `step.add payload kept: ${JSON.stringify(add.json?.command?.payload)}`);
	await waitRemoteApplied(ctx, remoteId, "step.add");
	const edit = await server(ctx, "POST", `/api/sync/remote-workflows/${remoteId}/commands`, { type: "step.edit", payload: { step_key: keyA, description: descA2 } });
	expectStatus(edit, 201, "server: queue step.edit");
	const editPayload = edit.json?.command?.payload ?? {};
	check(!("recover_on_failure" in editPayload) && !("max_recoveries" in editPayload), `step.edit without the fields must not send them: ${JSON.stringify(editPayload)}`);
	detail = await waitRemoteApplied(ctx, remoteId, "step.edit");
	const localId = detail.remote_workflow.local_id;
	ctx.details.localId = localId;
	ctx.details.remoteWorkflow = { recovery_model: detail.remote_workflow.recovery_model, status: detail.remote_workflow.status };
	check(detail.remote_workflow.recovery_model === "sonnet", `server remote workflow recovery_model: ${JSON.stringify(detail.remote_workflow.recovery_model)}`);

	// The hub's own steps.
	const onHub = await waitFor(async () => {
		const d = await hubWorkflow(ctx, localId);
		if (!d) return null;
		const a = d.steps.find((s) => s.description === descA2);
		const b = d.steps.find((s) => s.description === descB);
		return a && b ? { ...d, a, b } : null;
	}, SYNC_TIMEOUT_MS);
	if (!onHub) await hubWorkflow(ctx, localId, { log: true });
	check(onHub, `the hub's workflow ${localId} does not have the added and edited steps`);
	ctx.details.hub = { recoveryModel: onHub.workflow.recoveryModel, a: triple(onHub.a), b: triple(onHub.b) };
	check(onHub.a.recoverOnFailure === true && onHub.a.maxRecoveries === 2, `hub: edited step lost its fields: ${JSON.stringify(triple(onHub.a))}`);
	check(onHub.b.recoverOnFailure === true && onHub.b.maxRecoveries === 2, `hub: added step: ${JSON.stringify(triple(onHub.b))}`);
	check(onHub.workflow.recoveryModel === "sonnet", `hub: workflow recoveryModel ${JSON.stringify(onHub.workflow.recoveryModel)}`);

	// What comes back to the server: the remote plan mirror and the hub's reported snapshot.
	const mirrorA = detail.steps.find((s) => s.step_key === keyA);
	const mirrorB = detail.steps.find((s) => s.step_key === keyB);
	ctx.details.remoteSteps = detail.steps.map((s) => ({ step_key: s.step_key, description: s.description, recover_on_failure: s.recover_on_failure, max_recoveries: s.max_recoveries, on_client: s.on_client }));
	check(same(snakePair(mirrorA), [true, 2]) && same(snakePair(mirrorB), [true, 2]), `server remote steps: ${JSON.stringify(ctx.details.remoteSteps)}`);
	const snapshot = await waitFor(async () => {
		const d = await serverWorkflow(ctx, localId);
		if (!d?.workflow?.hasPlan) return null;
		const a = d.steps.find((s) => s.description === descA2);
		const b = d.steps.find((s) => s.description === descB);
		return a && b ? { ...d, a, b } : null;
	}, REPORT_TIMEOUT_MS);
	if (!snapshot) await serverWorkflow(ctx, localId, { log: true });
	check(snapshot, `the hub's snapshot of ${localId} (with the edit) never reached the server`);
	ctx.details.snapshot = { recoveryModel: snapshot.workflow.recoveryModel, a: triple(snapshot.a), b: triple(snapshot.b) };
	check(same(triple(snapshot.a).slice(0, 2), [true, 2]) && same(triple(snapshot.b).slice(0, 2), [true, 2]), `snapshot on the server: ${JSON.stringify(ctx.details.snapshot)}`);
	check(snapshot.workflow.recoveryModel === "sonnet", `snapshot recoveryModel: ${JSON.stringify(snapshot.workflow.recoveryModel)}`);
}

async function caseS5(ctx) {
	const name = qaName("s5");
	const descOn = `QA-s5 step with recovery ${RUN_ID}`;
	const descPlain = `QA-s5 plain step ${RUN_ID}`;
	const created = await server(ctx, "POST", "/api/templates", {
		name,
		tags: ["qa"],
		steps: [
			{ description: descOn, acceptanceCriteria: "nothing to check", recoverOnFailure: true, maxRecoveries: 2 },
			{ description: descPlain, acceptanceCriteria: "nothing to check" },
		],
	});
	const template = expectStatus(created, 201, "server: create template")?.template;
	check(template?.id, "server: no template in the create answer");
	ctx.details.templateId = template.id;
	check(same([template.steps?.[0]?.recoverOnFailure, template.steps?.[0]?.maxRecoveries], [true, 2]), `template step: ${JSON.stringify(template.steps?.[0])}`);
	check(same([template.steps?.[1]?.recoverOnFailure, template.steps?.[1]?.maxRecoveries], [false, 1]), `template plain step: ${JSON.stringify(template.steps?.[1])}`);

	const exported = expectStatus(await server(ctx, "GET", `/api/templates/${template.id}/export`), 200, "server: export template");
	const entry = exported?.templates?.[0];
	ctx.details.exported = { schemaVersion: exported?.schemaVersion, steps: entry?.steps?.map((s) => [s.recoverOnFailure, s.maxRecoveries]) };
	check(entry && same([entry.steps?.[0]?.recoverOnFailure, entry.steps?.[0]?.maxRecoveries], [true, 2]), `export bundle step: ${JSON.stringify(entry?.steps?.[0])}`);

	const copyName = qaName("s5-copy");
	const imported = await server(ctx, "POST", "/api/templates/import", { ...exported, templates: [{ ...entry, name: copyName }] });
	const copy = expectStatus(imported, 201, "server: import the exported bundle")?.templates?.[0];
	ctx.details.imported = { id: copy?.id, steps: copy?.steps?.map((s) => [s.recoverOnFailure, s.maxRecoveries]) };
	check(copy && same([copy.steps?.[0]?.recoverOnFailure, copy.steps?.[0]?.maxRecoveries], [true, 2]), `imported step: ${JSON.stringify(copy?.steps?.[0])}`);

	const oldName = qaName("s5-old");
	const old = await server(ctx, "POST", "/api/templates/import", {
		kind: "target.templates",
		schemaVersion: 1,
		templates: [{ name: oldName, tags: ["qa"], steps: [{ description: "QA-s5 old bundle step", acceptanceCriteria: null, manualReview: false, useSubagent: true, maxRetries: 1, retryIntervalSeconds: 0 }] }],
	});
	const oldStep = expectStatus(old, 201, "server: import an older bundle")?.templates?.[0]?.steps?.[0];
	ctx.details.oldBundle = { step: oldStep ? [oldStep.recoverOnFailure, oldStep.maxRecoveries, oldStep.maxRetries] : null };
	check(oldStep && same([oldStep.recoverOnFailure, oldStep.maxRecoveries, oldStep.maxRetries], [false, 1, 1]), `older bundle step: ${JSON.stringify(oldStep)}`);

	// Apply to a remote workflow: one step.add per template step, with the fields.
	const clientId = await linkSync(ctx);
	const remote = await server(ctx, "POST", "/api/sync/remote-workflows", { client_id: clientId, name: qaName("s5-remote"), agent: "claude" });
	const remoteId = expectStatus(remote, 201, "server: create remote workflow")?.remote_workflow?.id;
	check(remoteId, "server: no remote workflow in the create answer");
	ctx.details.remoteId = remoteId;
	await waitRemoteApplied(ctx, remoteId, "create");
	const applied = await server(ctx, "POST", `/api/sync/remote-workflows/${remoteId}/steps/from-template`, { template_id: template.id });
	const appliedJson = expectStatus(applied, [200, 201], "server: add steps from the template");
	const commands = appliedJson?.step_commands ?? appliedJson?.commands ?? [];
	ctx.details.applyCommands = commands.map((c) => ({ type: c.type, recover_on_failure: c.payload?.recover_on_failure, max_recoveries: c.payload?.max_recoveries }));
	check(commands.length === 2 && commands.every((c) => c.type === "step.add"), `apply queued ${JSON.stringify(ctx.details.applyCommands)}, expected two step.add`);
	const detail = await waitRemoteApplied(ctx, remoteId, "steps from template");
	const localId = detail.remote_workflow.local_id;
	ctx.details.localId = localId;
	const onHub = await waitFor(async () => {
		const d = await hubWorkflow(ctx, localId);
		if (!d) return null;
		const a = d.steps.find((s) => s.description === descOn);
		const b = d.steps.find((s) => s.description === descPlain);
		return a && b ? { a, b } : null;
	}, SYNC_TIMEOUT_MS);
	if (!onHub) await hubWorkflow(ctx, localId, { log: true });
	check(onHub, `the hub's workflow ${localId} does not have the template's steps`);
	ctx.details.hub = { on: triple(onHub.a), plain: triple(onHub.b) };
	check(onHub.a.recoverOnFailure === true && onHub.a.maxRecoveries === 2, `hub: template step with recovery: ${JSON.stringify(triple(onHub.a))}`);
	check(onHub.b.recoverOnFailure === false && onHub.b.maxRecoveries === 1, `hub: plain template step: ${JSON.stringify(triple(onHub.b))}`);
}

// --------------------------------------------------------------------------------
// Runner.

const CASES = [
	["S1", "Plan fields stored", caseS1],
	["S2", "Status recovering", caseS2],
	["S3", "Real-agent recovery reaches the server", caseS3],
	["S4", "Remote commands carry the recovery fields", caseS4],
	["S5", "Templates carry the recovery fields", caseS5],
];

const results = { startedAt: iso(), finishedAt: null, runId: RUN_ID, linking, cases: [] };

function writeResults() {
	try {
		fs.writeFileSync(RESULTS_FILE, `${JSON.stringify(results, null, 2)}\n`);
	} catch (err) {
		process.stderr.write(`could not write ${RESULTS_FILE}: ${String(err)}\n`);
	}
}

async function main() {
	const setup = newContext("setup");
	results.setup = setup;
	let setupError = null;
	try {
		await signIn(setup);
		await linkReport(setup);
	} catch (err) {
		setupError = err instanceof CaseFailure ? err.message : String(err?.stack ?? err);
	}
	for (const [id, title, run] of CASES) {
		const ctx = newContext(id);
		const started = Date.now();
		let ok = false;
		let reason = null;
		if (setupError) reason = `setup failed: ${setupError}`;
		else {
			try {
				await run(ctx);
				ok = true;
			} catch (err) {
				reason = err instanceof CaseFailure ? err.message : `error: ${String(err?.stack ?? err)}`;
			}
		}
		results.cases.push({ id, title, pass: ok, reason, ms: Date.now() - started, details: ctx.details, requests: ctx.requests });
		process.stdout.write(ok ? `PASS ${id} ${title}\n` : `FAIL ${id} ${title}: ${reason}\n`);
		writeResults();
	}
	// The hub stays linked to the server (report and sync both point at 8990).
	results.finishedAt = iso();
	results.allPassed = results.cases.length === CASES.length && results.cases.every((c) => c.pass);
	writeResults();
	process.exit(results.allPassed ? 0 : 1);
}

main().catch((err) => {
	process.stderr.write(`unexpected error: ${String(err?.stack ?? err)}\n`);
	results.fatal = String(err?.stack ?? err);
	writeResults();
	process.exit(1);
});
